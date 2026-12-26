---
'@polyrouter/shared': minor
'@polyrouter/control-plane': minor
'@polyrouter/frontend': minor
---

Two per-agent alerts for unattended jobs: `agent_silent` when an agent with a silence threshold
sends no authenticated request for that long, and `agent_failures_spike` when one agent's request
errors reach a threshold.

- Set the silence threshold on the Agents page or `PUT /api/agents/:id/silence-alert`.
- Both are off by default, and channels must subscribe to the new event types. One additive
  migration.
- New optional settings: `NOTIFY_AGENT_FAILURE_THRESHOLD` (unset),
  `NOTIFY_AGENT_FAILURE_WINDOW_MS` (3600000) and `NOTIFY_AGENT_SILENT_SWEEP_MS` (300000; `0`
  disables).
