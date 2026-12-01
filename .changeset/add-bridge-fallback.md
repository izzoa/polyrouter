---
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
---

A bridged request now falls back across the tier's batch-reserved entries

A batch-bridged request that fails or gets stuck is now tried on the tier's next batch-reserved entry, in position order, one job at a time. Each hop is a full-price new single-item batch job at that entry's own batch rate, with a cold cache, and never a synchronous call. `/v1/batches` is unchanged: a batch still goes only to the first reserved entry. The first job goes to the first entry that can serve the request, so an image request passes over a text-only batch API instead of being refused, and a request no entry can serve is refused at once with the first entry's own refusal. An entry whose provider setup is broken (no base URL, no credential, or a refused address) is passed over too; a host that does not resolve is not, and answers `503`.

**Which failures walk.** An attempt that ends with no result is followed by the next entry unless the failure describes the request: `bad_request`, `content_policy`, `policy_block` and `oversized_response` end the turn. So do the owner's cancel, a budget refusing the next job, and a failed check at the hop, which is admitted like new work (batches enabled, the agent still bridge-ready, the tier still bridged and wholly reserved, enough of the turn's time left, and an entry that can serve).

**A hop needs a waiting request.** polyrouter stores no request body, so only a request still attached to the turn can start the next job. A held stream does it as soon as an attempt ends, with nothing sent to the client for the hop. With no request waiting, nothing is submitted or spent, and the client's next attempt performs the due hop.

**Deadlines.** A tier gains "cancel an attempt after" (`bridgeAttemptDeadlineMs`, default 3 hours, from 10 minutes to 24 hours and no more than the turn's total), and the whole turn is bounded by `BRIDGE_TURN_TOTAL_MS` (24 hours), which the last attempt runs until. polyrouter cancels at the deadline and waits for the provider's own final state, so a slow cancel delays the turn and never buys a second job at once. A result that beats the cancel is delivered. An attempt cut with no result records the new batch kind `bridge_deadline`, not billed, and a turn that ends on one answers `504 batch_expired`. How fast each provider cancels, what it bills for a cancelled item, and whether each client stays attached across a hop are not yet probe-verified.

**One record per turn.** A turn is one `request_log` row, the final attempt's, with the earlier attempts in its failure trail. An earlier attempt the provider may have billed is a separate ledger row at its own price snapshot, written when the turn ends. Each job reserves its own budget ceiling and releases it when it ends.

**A new notification.** `bridge_failed` ("Batch-bridged request failed") is sent when a turn ends with no result and not by its owner's cancel, with the tier, the numbers of attempts and reserved entries, a fixed reason (`exhausted`, `deadline`, `terminal`, `budget`, `gated` or `unattended`), the last failure kind and the turn id, at most once an hour per agent and tier. A channel receives it only once subscribed to it.

**Dashboard and API.** The bridge dialog gains the per-attempt deadline field and states the walk, with its worst-case wait, in place of saying that only the first reserved entry serves. The card of a tier stored as `bridge` shows the deadline and edits it in place, and while the bridge is active a later reserved row reads as a bridge fallback. Tier reads carry `bridgeAttemptDeadlineMs` and a read-only `bridgeTurnTotalMs`. A bridged job in the `/api/batches` read gains `turnId`, `attempt`, `entryPosition`, `deadlineAt` and `hopDueAt`, and `?turnId=` lists a turn's attempts.

**Metrics.** `polyrouter_bridge_hops_total{trigger}`, `polyrouter_bridge_attempt_deadlines_total{provider}`, `polyrouter_bridge_turns_total{outcome}` and `polyrouter_bridge_hop_wait_seconds`, plus a `bridge.hop` span. None carries an id, tier, model or digest.

**Upgrade notes.**

- One migration runs on boot (`0052_complex_hellfire_club`): five nullable `batch_job` columns (`bridge_turn_id`, `bridge_attempt`, `bridge_entry_position`, `bridge_deadline_at`, `bridge_hop_due_at`), `tier.bridge_attempt_deadline_ms` (default 3 hours), four indexes, two widened CHECK constraints, and an idempotent backfill that records each existing bridged row as a turn of one attempt.
- A bridged request whose first reserved entry fails is now retried on the next reserved entry at that entry's price. A tier with one reserved entry still makes one attempt.
- Two new optional settings, each validated at boot with an error that names the variable and never its value: `BRIDGE_TURN_TOTAL_MS` (default `86400000`, 3600000 to 259200000) and `BRIDGE_HOP_MIN_REMAINING_MS` (default `900000`, 60000 up to the total). Details are in `docs/self-hosting.md`.
- `x-polyrouter-batch-id` now names the turn's first job, on every answer, and does not change when the turn falls back.
- Rollback: an older image ignores the new columns and ends a turn it finds mid-walk at its current attempt.
