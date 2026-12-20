---
'@polyrouter/frontend': minor
'@polyrouter/shared': minor
'@polyrouter/control-plane': minor
---

A Live page shows what is in flight right now, as one timeline row per agent

**The page.** Observe gains **Live** (`#/live`). Its one focal figure is the number of requests in flight, with waiting (no first token yet), streaming, slow (over 15 seconds) and peak beside it. Below, a step chart of the count sits over a swimlane timeline: one row per agent (or per provider or model, from a control), one bar per request, hatched while a stream waits for its first token and solid after, with the phase or outcome written on the bar. The window is 30 seconds, 60 seconds or 3 minutes.

**It cannot overflow.** The page shows five rows and `+ 5 more` reveals five more, `Show all` everything and `Show fewer` returns to five. `Showing 5 of 12 active agents` and `7 in flight in hidden agents` stay on screen, and the in-flight figure always counts every request. A row draws at most two to six lanes of bars, and the rest become a one-line `+34 running, not drawn` density strip that still counts them. The rows scroll in a 460px box under a pinned chart, so the page never grows with the number of requests or clients. The rows hold still while the pointer or keyboard focus is on them, or while Pause is on, and a `Paused · N new` pill counts what arrived.

**A request panel.** Activating a bar opens a panel (docked at 1440px and wider, the drawer below, a bottom sheet on a phone) with what is known while it runs: its phase in words, the time to its first token, and `Priced when it settles`. No cost, tokens or trace exist yet, so none is shown. Once it settles the panel offers the Request Inspector.

**What changed on the server.** The in-flight read gains `agentId`, `stream`, `firstTokenAt` and a derived `phase` on each item and an approximate `total` beside it, set when the first token commits (one extra `inflight.updated`). It stores only these ids and times in Redis, as before, and nothing about a prompt. There is no migration and no new setting.

**Upgrade notes.**

- No migration runs, and no stored or recorded value changes.
- The read's new fields are additive. A request already running when an older server was replaced shows with no agent (`Unattributed`).
