---
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
'@polyrouter/data-plane': minor
'@polyrouter/control-plane': minor
---

The Batches page shows what the batch bridge holds, how long it waits and what it costs against a labelled estimate

**The operating view.** Above the batch table, for the All and Bridged filters, the page gains three surfaces. **Held for agents** counts the bridged jobs running, the ones finished and waiting to be collected, and the requests between two entries of a tier, with the age of the oldest running job and a ceiling labelled _reserved, not spent_. **Wait by entry** gives the p50, p90 and longest turnaround of completed turns per entry, as polyrouter observed them, with no percentile below 10 turns, and counts the jobs still open, failed, expired or cut at their deadline. **Cost and a synchronous estimate** shows the recorded batch cost beside the same tokens priced at synchronous rates, marked as an estimate, with the turns that could not be compared and why, and under it **Charged for answers no agent received**. The card states no difference, ratio or percentage. A figure older than 45 seconds, or whose refresh failed, says `as of 14:02 · stale`, and a first read that failed says it could not load, never that nothing is held.

**The estimate.** Settlement stores it once, from the synchronous rates snapshotted when the job was submitted, and it is never recomputed against current prices. It never reaches the cost ledger, a budget, a limit or a metric. A job submitted before this release has no snapshot and reads "not compared".

**Finding jobs.** An origin filter (All, Bridged, API) is applied by the server, so a match beyond the newest 50 jobs is found, and the header count follows it. A terminal bridged job whose answer never reached an agent carries **Never delivered** under its **Bridged** marker, and an earlier attempt of a turn that moved to its next entry reads **Superseded by the next entry**. A bridged job's cost cell and failure line now state what was charged: for a job that ended without a completed item they show what the ledger charged, with "charged at an estimate" when the amount is one, instead of `$0.0000` and "nothing charged".

**Requests and the inspector.** A live batch row on the Requests page and the Overview carries **Bridged** where its job is bridged, and no column moves. A bridged request's inspector shows a `bridged` chip beside its mode, a **held** line (how long the job ran, with its submission and finish times, and the attempt for a later one), a **delivery** line (`delivered 14:42`, `waiting to be collected` or `never delivered`), and a batch job node and a delivery node in its route trace. A job that ended with no result words its outcome in a sentence and says what was charged, for five outcomes: a submission that was lost, one that could not be resolved, a provider removed while the job ran, an expiry, and a job polyrouter cancelled at its deadline. The recorded kind stays beside it.

**Claude Code.** `claude_code` is a new agent harness. Its snippet is the `env` block for `~/.claude/settings.json` (the origin without `/v1`, and the key as `ANTHROPIC_AUTH_TOKEN`) and names no model: whether Claude Code accepts a tier key as its model is not yet verified. The key-reveal dialog and onboarding step 1 gain a **Copy snippet** control, for a Claude Code agent a line saying where the snippet is saved and that the key never goes in a project's own file, and a collapsed **Use this agent with the batch bridge** section holding the recipe for that agent's harness. It never marks the agent bridge-ready. An existing agent keeps its harness, and `PATCH /api/agents/:id` still changes only `bridgeReady`.

**API.** `GET /api/analytics/bridge/held` and `GET /api/analytics/bridge/summary` are new, session-plane and owner-scoped, and carry no digest and no body. `GET /api/batches` takes `origin=api|bridge` (an unknown value is a `400`). A batch job's view gains `deliveredAt` and `costEstimated`, each request row gains `bridge` (null for a synchronous request and a `/v1/batches` item), and `batch.updated` carries `origin`. The dashboard's figures are tested against the real database; the turnaround against a provider's own console figure, and the Claude Code settings against the real client, are pending probe verification. See "The Batches page" in `docs/self-hosting.md`, "Watching the bridge" in `docs/batch-bridge.md` and `docs/connect-an-agent.md`.

**Upgrade notes.**

- One migration runs on boot (`0054_spooky_speed_demon`): seven nullable `batch_job` columns (the synchronous rate snapshot, its source and the stored estimate), three CHECK constraints and the index `batch_job_owner_terminal_submitted_idx`, which serves the Batches page's job list. There is no backfill, so jobs submitted before it read "not compared" and keep the cost they were settled at.
- No request path, header, error, notification or setting changes.
- Rolling back: an older image ignores the new columns, so there is nothing to run. Jobs it submits or settles carry no estimate and read "not compared" after you upgrade again.
