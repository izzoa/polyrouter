# Self-hosting

Requirements: Docker with **Compose v2**.

```bash
# One-liner (inspect it first if you prefer — see below):
curl -fsSL https://raw.githubusercontent.com/izzoa/polyrouter/main/install.sh | sh

# Or from a checkout (uses your working tree, downloads nothing):
git clone https://github.com/izzoa/polyrouter.git && cd polyrouter && ./install.sh
```

> The one-liner executes a remote script. To inspect first: download `install.sh`,
> read it, then run it — or use the checkout path.

The script checks Docker, fetches one pinned source archive (compose file and build
context always the same commit), generates secrets into a mode-600 `.env` (**never**
overwritten on re-run), and boots `docker compose -p polyrouter-selfhost up -d --build`.
The first build takes a few minutes. Manual alternative: copy `.env` values by hand
(four 32-byte-hex secrets via `openssl rand -hex 32`, plus `POSTGRES_PASSWORD`) and run
the same compose command from the repo. Re-running the installer from **inside** the
created `polyrouter/` directory is safe — it refreshes the source and keeps `.env`.

### Self-host from the prebuilt image

No checkout, no local build — pull the published multi-arch (amd64 + arm64) image and run
it next to Postgres + Redis. Make a directory with two files.

**`docker-compose.yml`** — pin a version (or use `:latest`):

```yaml
name: polyrouter-selfhost

services:
  app:
    image: ghcr.io/izzoa/polyrouter:0.35.0 # or :latest — pin the current release
    restart: unless-stopped
    ports:
      - '${POLYROUTER_HOST:-127.0.0.1}:${POLYROUTER_PORT:-3001}:3001' # loopback by default
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_healthy }
    stop_grace_period: 45s # drain in-flight streams on stop
    env_file: .env # optional tunables from the .env reference reach the container
    environment:
      NODE_ENV: production
      MODE: selfhosted
      BIND_ADDRESS: 0.0.0.0 # bind inside the container; host exposure is `ports`
      PORT: '3001'
      DATABASE_URL: postgresql://polyrouter:${POSTGRES_PASSWORD}@postgres:5432/polyrouter
      REDIS_URL: redis://redis:6379
      BETTER_AUTH_URL: ${APP_URL:-http://localhost:${POLYROUTER_PORT:-3001}}
      BETTER_AUTH_SECRET: ${BETTER_AUTH_SECRET:?set in .env}
      API_KEY_HMAC_SECRET: ${API_KEY_HMAC_SECRET:?set in .env}
      PROVIDER_CREDENTIAL_KEY: ${PROVIDER_CREDENTIAL_KEY:?set in .env}
      NOTIFY_CREDENTIALS_SECRET: ${NOTIFY_CREDENTIALS_SECRET:?set in .env}

  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: polyrouter
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set in .env}
      POSTGRES_DB: polyrouter
    volumes: ['polyrouter-pg:/var/lib/postgresql/data']
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U polyrouter -d polyrouter']
      interval: 5s
      timeout: 3s
      retries: 12

  redis:
    image: redis:7-alpine
    restart: unless-stopped
    volumes: ['polyrouter-redis:/data']
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 5s
      timeout: 3s
      retries: 12

  apprise: # optional notification fan-out (see below)
    image: caronc/apprise:latest
    profiles: ['apprise'] # only starts with `--profile apprise`
    restart: unless-stopped
    volumes: ['polyrouter-apprise:/config']

networks:
  default:
    ipam:
      config:
        - subnet: ${POLYROUTER_SUBNET:-172.28.5.0/24} # deterministic CIDR for NOTIFY_ALLOWED_ENDPOINTS

volumes:
  polyrouter-pg:
  polyrouter-redis:
  polyrouter-apprise:
```

**`.env`** — the app aborts at boot if any of the five secrets is missing. Generate real
values straight into the file (compose does **not** run shell substitution inside `.env`, so
these must be literal), then lock it down:

```bash
{
  for k in BETTER_AUTH_SECRET API_KEY_HMAC_SECRET PROVIDER_CREDENTIAL_KEY \
           NOTIFY_CREDENTIALS_SECRET POSTGRES_PASSWORD; do
    echo "$k=$(openssl rand -hex 32)"
  done
} > .env
chmod 600 .env
```

Then boot it — migrations run on start, no build step:

```bash
docker compose up -d
docker compose logs -f app       # watch it come up, then sign up at http://localhost:3001
```

Upgrade by bumping the `image:` tag (or tracking `:latest`) and pulling:

```bash
docker compose pull && docker compose up -d      # migrations run on boot
```

> This is the repo's `docker-compose.yml` with two doc-friendly changes: a pinned `image:`
> tag instead of a local `build:`, and the long list of optional pass-through vars collapsed
> into `env_file: .env`. The service names, volumes, pinned subnet, and `apprise` profile all
> match, so the **Operations** and **Apprise** notes below apply unchanged — every variable in
> the `.env` reference defaults when unset
> (the five secrets are required either way). To go public, expose the port and
> set `APP_URL` as in **Claim the instance** below.
>
> If `docker compose pull` returns `unauthorized`/`denied`, run `docker login ghcr.io`
> first — on a fork, the fork's own GHCR package may also not be public yet.

> **Already used the installer or a checkout?** Skip the local build by setting
> `POLYROUTER_IMAGE=ghcr.io/izzoa/polyrouter:latest` (or a pinned `:X.Y.Z`) in `.env` and
> running the compose command **without** `--build`. On a **fetch install** the compose
> flags go **before** the subcommand, exactly as the installer prints:
> `docker compose -p polyrouter-selfhost --env-file .env -f src/docker-compose.yml
--project-directory src pull`.

> **Compose commands below — checkout vs. one-line install.** The bare
> `docker compose -p polyrouter-selfhost …` form shown below assumes a **checkout**
> (compose file at the repo root). A **one-line (fetch) install** keeps the compose
> file under `src/` with `.env` beside it, so run the commands from inside the
> `polyrouter/` directory with the `--env-file .env -f src/docker-compose.yml
--project-directory src` flags placed before the subcommand — exactly the manage
> command the installer prints when it finishes.

**Claim the instance, then expose it.** The app publishes on **loopback only** by
default and the **first account to sign up becomes the admin** — sign up at
`http://localhost:3001` before exposing anything. To go public, set in `.env`:

```bash
POLYROUTER_HOST=0.0.0.0        # or keep loopback and use a reverse proxy
POLYROUTER_PORT=3001
APP_URL=https://polyrouter.example.com   # the real origin (auth callbacks/cookies)
```

then `docker compose -p polyrouter-selfhost up -d`. Put TLS and access control in
front with your reverse proxy — **`/api/health` and `/metrics` are unauthenticated
by design** (orchestration + Prometheus); restrict them at the proxy if the port is
public, or set `METRICS_ENABLED=false`.

**Container health probe:** the image's own `HEALTHCHECK` targets `/api/health` on
the configured `PORT` (default `3001`) — the identical exec-form Node probe on both
the baseline and `-semantic` variants, with **no `wget`/`curl` dependency** — so
changing `PORT` needs no healthcheck override, and the documented Node probe form
below runs unchanged on both variants. An override that shells out to base-image
utilities is **outside that guarantee**: a `wget` check works on the Alpine baseline
and breaks on the `-semantic` image's Debian-slim base. If your orchestrator defines
its own check anyway, use this form — shown as a compose override; a Kubernetes
`livenessProbe.exec.command` takes the same `["node", "-e", …]` array without the
leading `CMD`:

```yaml
healthcheck:
  test:
    [
      'CMD',
      'node',
      '-e',
      "const p=process.env.PORT||3001;require('http').get('http://127.0.0.1:'+p+'/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))",
    ]
```

### `.env` reference

| Variable                                                                                                  | Default                               | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`, `API_KEY_HMAC_SECRET`, `PROVIDER_CREDENTIAL_KEY`, `NOTIFY_CREDENTIALS_SECRET`       | generated                             | Required 32-byte-hex secrets (sessions, agent-key HMAC, credential + channel encryption at rest)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POSTGRES_PASSWORD`                                                                                       | generated                             | Database password — **initialization-only**: changing it later does NOT rotate the role password in postgres                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POLYROUTER_HOST` / `POLYROUTER_PORT`                                                                     | `127.0.0.1` / `3001`                  | Host interface/port the app is published on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `APP_URL`                                                                                                 | `http://localhost:3001`               | Public origin (Better Auth base URL) — set it when exposing. Also gates **links in notification emails**: a loopback value omits them (see Notification emails)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `METRICS_ENABLED`                                                                                         | `true`                                | Prometheus `/metrics` (404 when `false`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `OTEL_ENABLED` / `OTEL_EXPORTER_OTLP_ENDPOINT`                                                            | `false` / SDK default                 | OpenTelemetry traces for the proxy path (batched OTLP/HTTP export)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GOOGLE_/GITHUB_/DISCORD_CLIENT_ID`+`_SECRET`                                                             | unset                                 | Optional OAuth sign-in providers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `APPRISE_API_URL` + `NOTIFY_ALLOWED_ENDPOINTS`                                                            | unset                                 | Optional Apprise fan-out — see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` / `SMTP_SECURE`                       | unset (`PORT` 587, `SECURE` starttls) | Server-wide SMTP for password-reset **and invite** email — **active only when both `SMTP_HOST` and `SMTP_FROM` are set; otherwise password reset silently never sends and invites must be delivered by copying the link.** Rely on OAuth if you don't set it                                                                                                                                                                                                                                                                                                                                                           |
| `NOTIFY_AGENT_FAILURE_THRESHOLD` / `NOTIFY_AGENT_FAILURE_WINDOW_MS`                                       | unset (off) / `3600000`               | Per-agent failure alert: errors by one agent within the window (threshold at least 1, window at least 1000 ms) — see [Agent health alerts](#agent-health-alerts)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `NOTIFY_AGENT_SILENT_SWEEP_MS`                                                                            | `300000`                              | How often silent agents are looked for: `0` (never) or at least `60000` — see [Agent health alerts](#agent-health-alerts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ROUTING_AUTO_LAYERS`                                                                                     | `structural`                          | Which smart-routing layers are on. **Cascade (cheap→escalate) is OFF until you set `structural,cascade`** — the dashboard toggle just shows it greyed out otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ROUTING_AUTO_STICKY`                                                                                     | `on`                                  | Instance kill switch for [sticky auto routing](./routing.md#sticky-auto-routing). `on` (or unset) only makes it available: each tenant switches it on from the Routing page, and it starts off. `off` disables it for everyone                                                                                                                                                                                                                                                                                                                                                                                         |
| `ROUTING_AUTO_STICKY_TTL_SECONDS` / `ROUTING_AUTO_STICKY_TIMEOUT_MS`                                      | `3600` / `100`                        | How long a conversation's pin lasts (60-86400 seconds, not extended by use) and how long the proxy waits for Redis (10-1000 ms) before routing without it                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ROUTING_STRUCTURAL_WEIGHTS`                                                                              | built-ins                             | JSON override for the Layer-1 classifier. Ambient keys (`size` `code` `tools` `schema` `depth` `multimodal` `maxTokens`) merge over the defaults and normalize to sum 1; the `reasoning` key is the declared-hint adjustment magnitude in `[0, 0.5]` (default `0.1`), NOT normalized. A declared `reasoning_effort`/`thinking` steers the score; a maximal declaration routes `auto_high` directly                                                                                                                                                                                                                     |
| `ROUTING_WORKLOAD_THRESHOLDS`                                                                             | built-ins                             | JSON override for the structural **workload** classifier (detection only — routing happens through a configured Workload target): `codeShare` in `(0, 1]` (default `0.3`) and integer `codeMinChars ≥ 0` (default `200`). An `auto` request records workload `code` when fenced code is at least that share of the scanned window AND at least that many chars; `vision` (an image block) and `structured` (a declared JSON output format) are binary. Unknown keys / out-of-range values fail boot.                                                                                                                   |
| `CALIBRATION_SCHED_ENABLED` / `CALIBRATION_SCHED_CRON`                                                    | `true` / `0 4 * * *`                  | The per-tenant threshold-calibration sweep (opt-in PER TENANT from the Routing page; this pair gates the background worker instance-wide)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `CALIBRATION_WINDOW_DAYS` / `CALIBRATION_MIN_EDGE_SAMPLES` / `CALIBRATION_STEP` / `CALIBRATION_MAX_DRIFT` | `14` / `50` / `0.02` / `0.1`          | Calibration rails: evidence window, minimum fresh edge-zone samples (hard floor 50 — only raisable), bounded per-run step, and the max total drift from the instance thresholds. Every move is audited and one click from reverted                                                                                                                                                                                                                                                                                                                                                                                     |
| `BUDGET_FAIL_OPEN`                                                                                        | `true`                                | On a Redis/enforcement fault, block budgets **admit** the request (availability-first). Set `false` for a hard cap that returns `503` instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `TRUSTED_PROXY_CIDRS`                                                                                     | unset                                 | CIDRs of reverse proxies allowed to set `X-Forwarded-For` (rate-limit client-IP trust) — set it when behind a proxy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `NOTIFY_APPRISE_EGRESS_CONFIRMED`                                                                         | `false`                               | Cloud-mode (`MODE=cloud`) acknowledgement before Apprise delivery runs — the SSRF allowlist (`NOTIFY_ALLOWED_ENDPOINTS`) is still enforced independently                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `PRICING_REFRESH_URL`                                                                                     | LiteLLM catalog                       | Source for pricing refreshes (a bundled snapshot ships by default; the Settings page shows catalog status + a Refresh-now button for admins)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `CHATGPT_CATALOG_CLIENT_VERSION`                                                                          | unset                                 | Override the Codex version sent on ChatGPT model catalog listings. Use three dot-separated decimal parts of up to four digits each.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CLAUDE_CODE_CLIENT_VERSION`                                                                              | unset                                 | Override the Claude Code version sent by Kimi and Z.ai providers with client identity imitation enabled. Use the same version format as the Codex override.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `CLIENT_VERSION_RESOLUTION_ENABLED`                                                                       | `true`                                | Set to `false` to disable npm registry lookups and force Pinned mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PRICING_REFRESH_SCHED_ENABLED` / `PRICING_REFRESH_SCHED_CRON`                                            | `true` / `30 4 * * *`                 | **Daily automatic pricing refresh — ON by default** (self-host only): one outbound GET of LiteLLM's public price catalog per day; no tenant data is sent. Set `PRICING_REFRESH_SCHED_ENABLED=false` to opt out; manual refresh keeps working                                                                                                                                                                                                                                                                                                                                                                           |
| `PROXY_FIRST_EVENT_TIMEOUT_MS` / `PROXY_IDLE_TIMEOUT_MS`                                                  | `30000` / `30000`                     | Time-to-first-token / buffered-read idle bound — **raise both for slow local models** (a 30s prefill would otherwise 503 and trip the breaker). For ONE slow provider in a mixed chain, prefer its per-provider override (the provider form's "Advanced — patience for slow models") over raising the instance default: timeouts trip that provider's breaker, and while its recovery probe runs with doubled patience, a provider slower than 2× its bound stays in a skip loop until its patience is raised                                                                                                          |
| `PROXY_BREAKER_THRESHOLD`                                                                                 | unset (`5`)                           | Consecutive failures (5xx, timeouts, connection errors, 429 rate limits, 401 and 402 responses; not a 429 recognized as a plan quota or risk-control pause) that open a provider's circuit breaker, so calls to it are skipped until a recovery probe succeeds. Whole number, **1–100** (boot fails naming the variable otherwise). An admin can also set it under **Settings → Circuit breaker**; **the saved setting wins over this variable**, and Reset returns to it. A saved change reaches every instance within 30 s without a restart. Lower it if your providers fail slowly.                                |
| `PROXY_STREAM_HEARTBEAT_MS` / `PROXY_STREAM_EARLY_COMMIT_MS`                                              | `15000` / `20000`                     | Stream keepalives: a keepalive after this much client-facing silence on a streaming response, and an early `200` + SSE headers (then keepalives) when no first token has arrived by the second value — so a CDN/proxy idle limit (Cloudflare ~100s) never drops a slow or thinking stream. Each must be `0` (off) or below 60000. With the early commit on, a stream that fails **after** it gets its error inside the stream instead of an HTTP status; `PROXY_STREAM_EARLY_COMMIT_MS=0` restores status codes for every pre-first-token failure. See [Behind a reverse proxy or CDN](#behind-a-reverse-proxy-or-cdn) |
| `PROXY_DRAIN_RETRY_AFTER_S`                                                                               | `60`                                  | Seconds in the `Retry-After` header of the `503` that refuses new requests while the server is shutting down, so clients retry after the restart instead of failing the turn. Whole seconds, **1–60** (boot fails naming the variable otherwise). 60 is the ceiling because it is the largest delay common SDKs and Claude Code honour; beyond it they stop honouring the header or give up. Lower it if your container restarts faster.                                                                                                                                                                               |
| `PROXY_OUTPUT_LIMIT_RAISE`                                                                                | `true`                                | A request with reasoning effort `high` or above and a small output limit is sent with the limit raised to the serving model's maximum, so it can cost more than the `max_tokens` the client sent. Only `false` turns it off. See [High effort and small output limits](routing.md#high-effort-and-small-output-limits)                                                                                                                                                                                                                                                                                                 |
| `PROXY_THROTTLE_RETRY_AFTER_S`                                                                            | `5`                                   | When a request fails because every model in its chain is rate limited, unavailable, circuit-open or plan-paused, the `429`/`503` carries `Retry-After` in whole seconds (1 to 60): the soonest moment a model could answer, from polyrouter's own breaker and plan-pause state, never the provider's header. This value is used for a model that just failed transiently and has no remaining time of its own. **0–60** (boot fails naming the variable otherwise); `0` turns the header off for all of these answers.                                                                                                 |
| `AGENT_LIMITS_REDIS_TIMEOUT_MS`                                                                           | `50`                                  | Time the per-agent [request limits](./connect-an-agent.md#request-limits) wait for Redis at admission, **1–5000**. The limits **fail open**: a Redis fault or timeout admits the request and counts `polyrouter_agent_limit_faults_total`. There is no fail-closed mode.                                                                                                                                                                                                                                                                                                                                               |
| `AGENT_LIMITS_LEASE_MS`                                                                                   | `60000`                               | How long a concurrency slot outlives an instance that stops renewing it (a crash), **1000–3600000**. An open request renews its own slot. Boot fails naming the variable for a value out of range.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `BRIDGE_*` (13 variables) / `BATCH_BRIDGE_POLL_INTERVAL_MS`                                               | see [Batch bridge](#batch-bridge)     | Sizing and bounds for the opt-in batch bridge: the hold and retry delay, the claim windows, the resubmission, open-job, held-connection and slot caps, the bridged poll lane, and the total time of a turn that falls back across a tier's entries with the least of it a further attempt needs. They change nothing until an owner turns the bridge on for a tier.                                                                                                                                                                                                                                                    |
| `BRIDGE_CACHE_ALERT_ENABLED` / `BRIDGE_CACHE_ALERT_MIN_TURNS`                                             | `true` / `20`                         | The batch bridge's break-even cache alert, and the turns in a day it waits for. Bounds in [Batch bridge](#batch-bridge)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BRIDGE_ANTHROPIC_BETA` / `BRIDGE_OPENAI_CACHE_KEY`                                                       | unset / `off`                         | An optional `anthropic-beta` header on a bridged 1-hour create, and an optional OpenAI cache key. Bounds in [Batch bridge](#batch-bridge)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `BATCH_OPENAI_*` (2) / `BRIDGE_OPENAI_OUTPUT_EXPIRES_S` / `BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS`             | see below                             | What polyrouter asks OpenAI to keep of a batch job's files: whether the uploaded prompt file is deleted once its job is over or its create was rejected, how long that file lives (`BATCH_OPENAI_DELETE_INPUT_FILE`, `BATCH_OPENAI_INPUT_EXPIRES_S`), how long a bridged job's result file lives (`BRIDGE_OPENAI_OUTPUT_EXPIRES_S`), and the most one delete may take (`BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS`). They change what OpenAI keeps, not what polyrouter stores. Bounds in [Batch upstream retention](#batch-upstream-retention)                                                                                |
| `BATCH_ADMISSION_*` (11)                                                                                  | see below                             | The optional admission gate in front of each batch provider: whether it runs, the retry delay of its refusal, the bound on its Redis call, the heal interval, and seven caps, one per provider limit. A cap of `0` turns its limit off. It refuses new batch work with `429 batch_provider_limit` before any job exists, and it fails open on any Redis fault. Defaults, bounds and where each figure comes from in [Provider admission limits](#provider-admission-limits)                                                                                                                                            |
| `SEMANTIC_MODEL_PATH`                                                                                     | unset                                 | Opt-in **Layer 2 semantic embedder**: path to a local model bundle (see the semantic-layer section) — pair it with `semantic` in `ROUTING_AUTO_LAYERS`. Also enables the semantic **workload** source (`research` / `writing`). Unset = the module is absent entirely; a set-but-broken path fails boot loudly                                                                                                                                                                                                                                                                                                         |
| `EVENTS_ENABLED`                                                                                          | `true`                                | Dashboard live event stream (`GET /api/events`). `false` turns it off entirely and the dashboard stays on its normal polling refresh — no feature is lost, only push                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `EVENTS_HEARTBEAT_MS`                                                                                     | `25000`                               | Keep-alive interval; must stay under your proxy's idle-reap window (boot fails if ≥ 60s). Also bounds how fast a revoked session's open stream is closed                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SEMANTIC_TIMEOUT_MS` / `SEMANTIC_MAX_INPUT_CHARS` / `SEMANTIC_CONCURRENCY`                               | `50` / `2000` / `2`                   | Embedder bounds: per-embed hard timeout, input cap before tokenization, concurrent-inference cap (saturation skips the layer for that request). Out-of-bounds values reject boot                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SEMANTIC_WORKLOAD_MARGIN` / `SEMANTIC_WORKLOAD_MIN_SIM`                                                  | `0.05` / `0.20`                       | Semantic **workload** rails (need the semantic module): a structural-`none` `auto` request records `research` / `writing` only when the winning class leads the runner-up by ≥ `MARGIN` (the discriminating rail) and its cosine is ≥ `MIN_SIM` (a near-orthogonal guard; the spike showed 0.30 cost recall for no precision). Both ≤ 4 decimals, both part of the `semantic/…` workload revision, so a change never silently mixes two populations                                                                                                                                                                    |
| `POLYROUTER_SUBNET` / `POLYROUTER_IMAGE`                                                                  | `172.28.5.0/24` / built               | Compose network CIDR (change on a collision) / prebuilt image override                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

> **Batch and cache pricing.** The price catalog carries the rates a cached batch item needs:
> the batch pair, the batch cache-read and cache-write rates, and the synchronous 1-hour
> cache-write rate. They all come from LiteLLM's catalog, through the bundled snapshot and the
> refresh above. With the one exception below, nothing is curated or computed from a multiplier,
> so a cached batch item is priced once the catalog carries its batch cache rates, and a rate no
> source publishes stays unknown. A batch submitted before an upgrade keeps the prices it was
> submitted with and is never re-priced.
>
> - **After upgrading,** an admin may press **Refresh now** (Settings page) to pick the new rates
>   up at once instead of at the next daily pull.
> - **The one exception: Anthropic's batch 1-hour cache write.** No source publishes it, so it is
>   computed as 2 x the model's batch input rate from Anthropic's documented rule, labelled
>   `documented_rule` and stored with the rule's page on the job and the rows it prices. It is not
>   a published price, and no billed item has been compared with it yet. A sourced figure wins, and
>   so does `batchCacheWrite1hPricePer1m` in `POST /api/pricing/:modelKey/override`. See
>   [The 1-hour write rate](./batch-bridge.md#the-1-hour-write-rate).
> - **An override replaces the whole price set.** It appends a new `manual` version in which
>   every rate and every other field it omits (context window, output cap, capability flags)
>   becomes unknown, and a batch cache rate is accepted only with the batch pair in the same
>   body. While that version is the latest for its model, no bundled snapshot, admin body or
>   refresh writes that model again, and no endpoint releases it.
> - **If you overrode a model's batch pair before upgrading** (for example Claude Sonnet 5.5,
>   which an earlier release could not price for batch), you get none of this release's batch
>   cache rates for it (only an Anthropic model's 1-hour write, computed from your batch input),
>   and its cached batch items keep recording an unknown cost. Re-submit the
>   override with the full set: the synchronous pair and cache rates, the batch pair, and the
>   batch cache rates, plus any context window, output cap or capability flags you want to
>   keep. For `anthropic:claude-sonnet-5-5` the rates, per 1M tokens, are `inputPricePer1m` 2,
>   `outputPricePer1m` 10, `cacheReadPricePer1m` 0.1, `cacheWritePricePer1m` 2.5,
>   `cacheWrite1hPricePer1m` 4, `batchInputPricePer1m` 1, `batchOutputPricePer1m` 5,
>   `batchCacheReadPricePer1m` 0.05 and `batchCacheWritePricePer1m` 1.25. Without an override,
>   Sonnet 5.5 is priced for batch by the bundle and the refresh, its batch 1-hour write computed
>   by the documented rule.
> - **A failed batch item is recorded not billed** (`billed` false, `cost` 0, its input tokens
>   still flagged as an estimate) when its result reports the failure: an Anthropic `errored`
>   result, a non-2xx item response, an OpenAI error-file line such as `batch_expired`, or an
>   OpenRouter error entry. One the provider answered 2xx but whose body could not be read, and
>   one in an unrecognised result shape, stay billed at their per-item estimate, because the
>   provider may have charged for them.

> **Outbound identity.** polyrouter identifies itself to every upstream it contacts (your
> providers, their OAuth token endpoints, the pricing source and the Apprise sidecar) as
> `User-Agent: polyrouter/<version>`, where `<version>` is the release version the dashboard
> shows. It never forwards a calling agent's `User-Agent`, and the value is not configurable.

> The optional tunables above are compose pass-through: set one in `.env` and it reaches
> the container (the compose file sets the deploy-invariant ones — bind address, mode,
> `NODE_ENV`, DB/Redis URLs — itself). In the repo's `docker-compose.yml` (checkout and
> installer installs) that hand-off is an **explicit allowlist**: the app service's
> `environment:` block is the list of what actually crosses into the container, and a key
> you put in `.env` without adding it there is silently ignored. The prebuilt-image example
> above passes everything through instead (`env_file: .env`), so it has no such filter. The `SEMANTIC_*` knobs are the one deliberate exception —
> they are declared in `docker-compose.semantic.yml`, so layer that override file to tune
> them (`SEMANTIC_MODEL_PATH` is baked into the `-semantic` image, so the embedder loads
> either way — but semantic routing also needs `semantic` in `ROUTING_AUTO_LAYERS`, which
> the override file sets; without it the layer silently stays off). The config registry in the source
> (`packages/*/src/**` config schemas) is the exhaustive list — defaults,
> required-in-production secrets, and dev fallbacks are declared there.

**Secret rotation caveat:** `PROVIDER_CREDENTIAL_KEY` and `NOTIFY_CREDENTIALS_SECRET`
encrypt stored provider/channel credentials — rotating them orphans those rows (you
would re-enter the credentials). This is why the installer never regenerates `.env`.

### Behind a reverse proxy or CDN

Reverse proxies, load balancers, and CDNs close a connection their origin leaves silent
for too long — Cloudflare after about **100 seconds**, nginx's default `proxy_read_timeout`
after 60. An LLM stream can easily be that quiet: a cascade's cheap first attempt runs
buffered, a large prompt takes a while to reach its first token, and a thinking model's
reasoning isn't forwarded. polyrouter keeps streaming responses alive on its own:

- **After the first token**, whenever `PROXY_STREAM_HEARTBEAT_MS` (15s) passes with nothing
  sent, it writes a keepalive — an SSE comment line (`: keep-alive`) for OpenAI clients, and
  Anthropic's own `event: ping` for `/v1/messages` clients. Keepalives are never model
  output and never count toward tokens or cost.
- **Before the first token**, if none has arrived after `PROXY_STREAM_EARLY_COMMIT_MS`
  (20s), it sends `200` and the SSE headers early and keeps the connection alive with
  comment keepalives. Fallback and cascade still run exactly as before until the first
  token — only the HTTP response has started, not a model. If every model then fails, the
  error arrives **inside the stream** (the same error type and message, in your protocol's
  streaming-error shape) rather than as an HTTP status; set `PROXY_STREAM_EARLY_COMMIT_MS=0`
  if your client needs status codes for those late failures. The same applies to
  `Retry-After` on a throttled or unavailable chain: a failure before the early commit is an
  HTTP error that carries it, and one after it is the in-stream frame, which carries none.
- Streams send `X-Accel-Buffering: no`, so nginx-style buffering doesn't hold keepalives
  back.

Limits: keepalives reset **idle** timers, not a hard cap on total request time, and
**non-streaming** requests can't carry them — use `stream: true` for calls that may take
longer than your proxy's limit.

### Batch bridge

The [batch bridge](./batch-bridge.md) serves an interactive request that names an opted-in,
batch-only tier through real provider batch jobs, one at a time: a job, then, if it fails or gets
stuck, a job on the tier's next reserved entry. It is off until an owner turns it on for a
tier, so none of the settings below changes a deployment that does not use it: they only size and
bound it once it is on. Each is validated at boot against its bound, and a value out of bounds
fails boot with an error that names the variable and never its value. A millisecond or count
setting also has a ceiling of 2147483647.

| Variable                        | Default    | Bound                                 | Purpose                                                                                                                                                                                                                |
| ------------------------------- | ---------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BRIDGE_NONSTREAM_HOLD_MS`      | `50000`    | 1000 up to, not including, 60000      | The longest a request that is not streaming, or a stream held like one, waits before it is answered `429 batch_pending`. It stays under the 60 s intermediary idle-reap floor so a reverse proxy never drops it first. |
| `BRIDGE_RETRY_AFTER_S`          | `10`       | 1–60                                  | Whole seconds in the `Retry-After` of a retryable bridge answer. 60 is the largest delay common SDKs and Claude Code honour.                                                                                           |
| `BRIDGE_WAKE_POLL_MS`           | `5000`     | 500–30000                             | How often a waiting request re-reads its job row, as a backstop to the in-process wake that normally ends its wait.                                                                                                    |
| `BRIDGE_REDELIVERY_GRACE_MS`    | `900000`   | at least 0                            | How long after its first delivery a result keeps being redelivered to an identical retry, so a response cut mid-write is not lost.                                                                                     |
| `BRIDGE_CLAIM_TTL_MS`           | `86400000` | at least `BRIDGE_REDELIVERY_GRACE_MS` | How long after a job turns terminal its result keeps answering retries if it was never delivered.                                                                                                                      |
| `BRIDGE_SUBMISSION_UNKNOWN_MS`  | `600000`   | above 120000 and below 21600000 (6 h) | How long an ambiguous create, one whose answer was lost, holds its claim before the claim is released.                                                                                                                 |
| `BRIDGE_RESUBMIT_WINDOW_MS`     | `3600000`  | at least 1                            | The window of the per-fingerprint resubmission cap. It is also how long after its claim closes a request's digest is erased.                                                                                           |
| `BRIDGE_MAX_RESUBMITS`          | `3`        | at least 1                            | The most closed claims one fingerprint may have per `BRIDGE_RESUBMIT_WINDOW_MS`, so a retry loop cannot buy unbounded batch work. Over it, `429 bridge_capacity`.                                                      |
| `BRIDGE_MAX_OPEN_PER_AGENT`     | `16`       | at least 1                            | The most open bridged jobs one agent may have.                                                                                                                                                                         |
| `BRIDGE_MAX_HELD`               | `256`      | at least 1                            | The most connections one instance holds open for waiting bridged requests.                                                                                                                                             |
| `BRIDGE_IDENTICAL_SLOTS`        | `4`        | 1–16                                  | How many concurrent open claims one fingerprint may have, for clients that send the same call several times at once.                                                                                                   |
| `BATCH_BRIDGE_POLL_INTERVAL_MS` | `10000`    | at least 1000                         | How often the bridged poll lane checks open bridged jobs. It is separate from `BATCH_POLL_INTERVAL_MS`, which paces `/v1/batches` jobs.                                                                                |
| `BRIDGE_TURN_TOTAL_MS`          | `86400000` | 3600000–259200000                     | The most one turn may take across all its attempts, counted from the first job's submission. The last attempt runs until it; a turn nobody returns to is closed when it passes.                                        |
| `BRIDGE_HOP_MIN_REMAINING_MS`   | `900000`   | 60000 up to `BRIDGE_TURN_TOTAL_MS`    | The least of the total that must be left for the next entry to be tried, so a job that could not plausibly finish is never paid for.                                                                                   |

How long an attempt may run before the next entry is tried is **a tier setting, not a variable**:
**Cancel an attempt after (hours)** on the Routing page, or `bridgeAttemptDeadlineMs` on
`PATCH /api/routing/tiers/:id`. It defaults to 3 hours, accepts 10 minutes to 24 hours and cannot
exceed `BRIDGE_TURN_TOTAL_MS`; if you lower the total below a stored value, new attempts are cut
at the total. See [Batch bridge](./batch-bridge.md#deadlines).

The bridge's prompt-cache policy has four settings of its own, validated at boot like the ones
above. Which lifetime a tier asks for is again a tier setting, not a variable. See
[Cache lifetime](./batch-bridge.md#cache-lifetime).

| Variable                       | Default | Bound                                                                       | Purpose                                                                                                                                                                                          |
| ------------------------------ | ------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BRIDGE_CACHE_ALERT_ENABLED`   | `true`  | `true` or `false`                                                           | Whether the `bridge_cache_below_breakeven` alert is sent. The counters, the stats read and the metrics run either way.                                                                           |
| `BRIDGE_CACHE_ALERT_MIN_TURNS` | `20`    | at least 1                                                                  | How many turns in one day an agent, entry and lifetime needs before its cache-read share is judged.                                                                                              |
| `BRIDGE_ANTHROPIC_BETA`        | unset   | up to 8 comma-separated values, each 1–64 of `A-Z a-z 0-9 . _ -`, no spaces | The `anthropic-beta` header on the create of a bridged Anthropic job that carries a 1-hour marker, and on no other call. Whether one is needed is not yet verified, and no value is recommended. |
| `BRIDGE_OPENAI_CACHE_KEY`      | `off`   | `on` or `off`                                                               | A per-owner pseudonymous `prompt_cache_key` on bridged OpenAI items. Whether a batch item honours it is not yet verified.                                                                        |

> **Compose pass-through.** The repo's `docker-compose.yml` forwards only the keys on its app
> service's `environment:` allowlist, as described above, and none of the fourteen bridge settings,
> the four cache settings, the four [upstream-retention settings](#batch-upstream-retention) or the
> eleven `BATCH_ADMISSION_*` [admission settings](#provider-admission-limits) is on it. A value in
> `.env` is silently ignored by a checkout or installer install until you add the key there (a
> bare `BRIDGE_MAX_HELD:`, `BRIDGE_OPENAI_CACHE_KEY:`, `BATCH_OPENAI_INPUT_EXPIRES_S:` or
> `BATCH_ADMISSION_ENABLED:` line passes it through). The prebuilt-image example passes every
> variable in `.env` through.

- **Upgrade:** two additive migrations run on boot: every existing tier stays at `refuse` with the
  default 3-hour deadline, every existing agent stays not bridge-ready, and every existing batch
  job stays a `/v1/batches` job. The second backfills only rows the bridge itself wrote, as turns
  of one attempt. Nothing is bridged until an owner opts a tier in and marks an agent ready.
- **Cost of fallback:** each further entry a turn tries is a new full-price batch job at that
  entry's rate, with a cold cache. See [Which model serves](./batch-bridge.md#which-model-serves).
  Live provider behaviour, cancel latency included, is not yet verified.
- **Deploys:** a bridged request still waiting for its result carries no model output, so at the
  start of a shutdown it is released at once, before the 15 s stream drain: with a `503`,
  `Retry-After: PROXY_DRAIN_RETRY_AFTER_S` and `x-should-retry: true` before any header, or one
  in-stream error frame after an early commit. **Its job keeps running at the provider** and is
  never cancelled. After the restart the poller resumes it from Postgres and the client's retry
  attaches to it. A bridged result that is already being written drains like any other stream.
  Buffered bridged requests no longer hold the shutdown until Compose's 45 s `SIGKILL`. A shutdown
  cancels no attempt: the poller's deadline cancels resume after the restart.
- **Privacy:** the digest the bridge stores, how long it lives and what keeps it alive are in
  [Operations](#operations), beside the backup note.
- **Rollback:** an older image ignores the new columns, the fallback's included, so a turn it
  finds mid-way ends at its current attempt and nothing further is tried. A tier left opted in gets
  the older `batch_reserved_tier` refusal, and open bridged jobs keep being polled and settled by
  the older sweep as ordinary batch rows, without delivery. One thing needs your hand **before**
  you downgrade: an older image does not know the `bridge_echo_unverified` flag, so it would settle,
  and honour an owner's cancel on, a job polyrouter adopted by matching it to a provider's batch
  list whose identity it never confirmed, and that batch may not be ours. Fail those non-terminal
  rows first:

  ```sql
  UPDATE batch_job
     SET status = 'failed',
         error_kind = 'submit_unresolved',
         settled_cost_micros = 0,
         terminal_at = now(),
         stalled_since = NULL,
         updated_at = now()
   WHERE bridge_echo_unverified
     AND status NOT IN ('completed', 'failed', 'expired', 'cancelled');
  ```

  A budget reservation the failed rows held is recomputed from the remaining open rows at the next
  reconcile. Digests stay on their rows until a newer image's sweep runs again. To remove them
  now, run `UPDATE batch_job SET bridge_key = NULL;`. The row and every other column stay.

- **Cache-lifetime upgrade:** one more additive migration (`0053_white_lester`) adds
  `tier.bridge_cache_ttl` and `batch_job.cache_ttl`, and the `cache_write_1h_basis` and
  `cache_write_1h_basis_url` pair on `batch_job`, `request_log` and `request_attempt`, with five
  CHECK constraints, no index and no backfill. Every tier reads `keep`; every existing job's
  `cache_ttl` and every row's basis and URL are NULL.
- **Cache-lifetime deploy:** no request's cache lifetime changes until an owner sets a tier to
  `1h`. These do apply from the first boot, whatever the tiers say: a bridged request whose cache
  markers break the provider's rules is refused at once; an Anthropic item carrying a 1-hour marker
  reserves more under a `block` budget, `/v1/batches` items included; an Anthropic batch item that
  writes at one hour records a cost by the documented rule instead of an unknown one, where the
  model's batch input rate is known; and the cache counters and metrics start, with the break-even
  alert going to channels subscribed to it.
- **Cache-lifetime rollback:** nothing to run. An older image ignores every new column: a tier
  stored `1h` behaves as `keep`, and jobs and ledger rows keep their recorded `cache_ttl`, basis
  and URL. No recorded cost changes. A row the older image writes carries no basis, and the Redis
  counters expire by themselves within seven days.

### Batch upstream retention

OpenAI is the one batch provider that stores a job's prompt as a **file**: polyrouter uploads the
batch's JSONL input, and OpenAI writes the results to an output file and an error file. Before this
release polyrouter set no expiry on any of them, and a create OpenAI rejected left its uploaded
prompt behind, so every file lived OpenAI's own 30-day default. The four settings below bound that,
for jobs from `/v1/batches` and from the [batch bridge](./batch-bridge.md) alike. **Each changes
what OpenAI keeps, not what polyrouter stores:** polyrouter stores nothing new and no row, price or
recorded cost changes. Each is validated at boot, and a value out of bounds fails boot with an error
that names the variable and never its value.

| Variable                            | Default  | Bound                                                                                                                                                                                              | Purpose                                                                                                                                                                                                                                                                                           |
| ----------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BATCH_OPENAI_DELETE_INPUT_FILE`    | `true`   | only the word `false` turns it off                                                                                                                                                                 | Whether polyrouter deletes the OpenAI input file, which holds the prompt, when OpenAI rejects a create and when a job is over. An unset or any other value leaves it on, so a mistyped value never keeps a prompt at OpenAI. Its effect is on what OpenAI keeps, not on what polyrouter stores.   |
| `BATCH_OPENAI_INPUT_EXPIRES_S`      | `172800` | `0`, or 3600 to 2592000 and at least the 24-hour completion window plus `BATCH_WINDOW_MARGIN_MS` plus one hour (93600 at the defaults)                                                             | How long OpenAI keeps an uploaded input file, counted from its creation, for every OpenAI batch. It is the backstop under both deletes and bounds every orphan one misses. `0` sends none, so OpenAI's 30-day default applies. Its effect is on what OpenAI keeps, not on what polyrouter stores. |
| `BRIDGE_OPENAI_OUTPUT_EXPIRES_S`    | `172800` | `0`, or 3600 to 2592000 and at least one hour more than the longer of `BRIDGE_CLAIM_TTL_MS` plus `BRIDGE_REDELIVERY_GRACE_MS` and `BRIDGE_TURN_TOTAL_MS`, in whole seconds (90900 at the defaults) | How long OpenAI keeps the result file of a **bridged** job, counted from when the batch finishes and the file is written. `0` sends none, so OpenAI's 30-day default applies, and the minimum is not checked. Its effect is on what OpenAI keeps, not on what polyrouter stores.                  |
| `BATCH_UPSTREAM_CLEANUP_TIMEOUT_MS` | `5000`   | 500 to 30000                                                                                                                                                                                       | The most one delete call may take, whether after a rejected create or after a job is over, so a slow OpenAI cannot hold the poller's lane. A delete that outruns it is abandoned and the file is left to its expiry, so its effect is on what OpenAI keeps, not on what polyrouter stores.        |

What OpenAI keeps, at the defaults:

- **The prompt.** An input file expires 48 hours after it is uploaded at worst, and is deleted
  within seconds of the poller recording its job as over (completed, failed, expired or
  cancelled), after the job is settled and any waiting bridged request has been woken. A create
  OpenAI rejects deletes the file it uploaded at once, and a create that ended with no answer (a
  timeout, a network fault or an abort) deletes nothing, because the batch may exist and use the
  file, so the 48-hour expiry bounds it. A job whose provider batch id was adopted by matching a
  provider's list and never confirmed, a job with no provider id, and a job whose provider has been
  removed are not deleted either, because no file is provably this job's own, and the file is left
  to its expiry. A job that was already over before an upgrade is not revisited, so its files keep
  OpenAI's own default.
- **The result.** A bridged job's output file expires 48 hours after it is written, not after 30
  days, and a `/v1/batches` job's result keeps the 30-day default, because a `/v1/batches` caller
  expects it for as long as the provider keeps it. The output expiry must outlast every answer a
  claim can still give from that file, so boot fails naming `BRIDGE_OPENAI_OUTPUT_EXPIRES_S` when
  it is below the minimum in the table. If you raise `BRIDGE_CLAIM_TTL_MS`,
  `BRIDGE_REDELIVERY_GRACE_MS` or `BRIDGE_TURN_TOTAL_MS`, raise this setting with them.
- **What is never deleted.** polyrouter never deletes an output or error file: a bridged delivery
  reads its result from OpenAI again each time and `/v1/batches` streams it on request, so those
  files leave OpenAI by their expiry alone.
- **Other providers.** Anthropic and OpenRouter take a batch's items inline, so polyrouter uploads
  no file to them, sends no expiry and deletes nothing. It does not delete what either keeps of a
  job.
- **A failed delete changes nothing.** The job, its cost and its reservation are untouched, no
  notification is sent, and the log line names `batch <id>` and the error class only. It is
  counted as `failed` in `polyrouter_batch_upstream_cleanup_total`
  ([Observability](./batch-bridge.md#observability)).

Like the bridge settings, none of these four is on the compose allowlist: add a bare key such as
`BATCH_OPENAI_INPUT_EXPIRES_S:` to the app service's `environment:` block, as the Compose
pass-through note under the bridge settings above describes.

- **Upgrade:** no migration and no stored or recorded value changes. From the first boot every
  new OpenAI upload carries the 48-hour expiry, a bridged create carries the output expiry, and a
  finished job's input file is deleted. Set `BATCH_OPENAI_DELETE_INPUT_FILE=false` and the two
  expiries to `0` to keep OpenAI's own behaviour.
- **Rollback:** nothing to run. An older image sends no expiry and deletes nothing, and the files
  of jobs it handles keep OpenAI's 30-day default.

### Provider admission limits

A provider limits how much new batch work an account may start and refuses the rest with a `429`.
**Admission** lets polyrouter count that work in Redis and refuse a new job itself, before it
exists, when the job would take a provider past a figure you set. One gate serves a bridged
request, a bridged fallback hop and `POST /v1/batches`. It is on by default, with the figures
below. What it is, and what it is not:

- **An optimization that fails open.** It sits in front of the provider's own limit and never
  replaces it: the provider's own `429` is handled exactly as before. If Redis cannot answer (a
  connection fault, a script error, or a call slower than `BATCH_ADMISSION_REDIS_TIMEOUT_MS`), the
  request is admitted exactly as it would be without the gate and counted as `unavailable`, with
  one warning in 30 seconds that names the error class only. No setting makes it fail closed.
- **A poll is never gated.** A status check, a result read, a cancel and a list are never
  refused, delayed or throttled by it, so a job already paid for always reaches its end. For
  Anthropic they are counted (below), and that count is never awaited.
- **A refusal is free and retryable.** It is `429 batch_provider_limit` with a `Retry-After` of 1
  to 60 seconds and `x-should-retry: true`, in the caller's own protocol (see
  [Errors and headers](./batch-bridge.md#errors-and-headers)). No job row, claim, budget
  reservation, `request_log` row or provider call exists afterwards, so nothing is charged, and a
  refusal does not count toward `BRIDGE_MAX_RESUBMITS`. A client's retry is new work and is judged
  again.
- **Only new work is judged.** A retry that attaches to an open job, a result that is delivered
  again and a synchronous request are never gated. A fallback hop is judged for its own entry: if
  that provider is at its cap the turn is refused and stays due for its hop, so the retry tries
  the hop again. The bridge never skips to another entry because of a cap, so the served model
  and its price never change.
- **Per provider row, not per credential.** Each provider row has its own counters, shared by
  every app instance through Redis and never by two owners. Two rows that use the same provider
  key each count alone, so together they can pass the account's limit, and the provider's own
  `429` stays the backstop. A single request larger than a queue limit's whole figure could never
  fit even an empty queue, so it is admitted, with a warning that names the setting, and the
  provider decides.

It stores nothing durable and adds no migration: the counters are Redis keys, and the heal below
rebuilds them from the job rows. The eleven settings are validated at boot, and a value out of
bounds fails boot with an error that names the variable and never its value.

| Variable                                         | Default  | Bound                              | Purpose                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------ | -------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BATCH_ADMISSION_ENABLED`                        | `true`   | only the word `false` turns it off | Whether the gate runs at all. Off, nothing in it runs: no Redis call, no counter, no heal. Any other value leaves it on, so a mistyped value never silently drops a guard against a provider ban.                                                                                                        |
| `BATCH_ADMISSION_RETRY_AFTER_S`                  | `10`     | 1 to 60                            | The `Retry-After`, in whole seconds, of a refusal by a queue or concurrency limit, because nobody knows when a running job ends. A request-rate refusal says instead how long until the oldest counted event leaves its window, rounded up and clamped to 1 to 60. It is never the provider's own value. |
| `BATCH_ADMISSION_REDIS_TIMEOUT_MS`               | `1000`   | 50 to 5000                         | The bound on one admission call to Redis, and so the most the gate can delay a request. A slower or unreachable Redis admits the request.                                                                                                                                                                |
| `BATCH_ADMISSION_HEAL_INTERVAL_MS`               | `60000`  | 10000 to 2147483647                | How often the heal reconciles the queue and concurrency holds with the job rows. At least 10 seconds, so it is never a hot loop against Postgres.                                                                                                                                                        |
| `BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR`        | `1800`   | 0 to 1000000                       | OpenAI batch creates in a rolling hour, per provider row. `0` turns the limit off.                                                                                                                                                                                                                       |
| `BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS`     | `0`      | 0 to 2147483647                    | Input tokens held by one OpenAI model's unfinished jobs, per provider row and model, in polyrouter's own `chars/4` estimate, not OpenAI's count. Off until you set it.                                                                                                                                   |
| `BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE`  | `900`    | 0 to 1000000                       | Requests to Anthropic's batch endpoints in a rolling minute, per provider row: each create, and with the cap set also each status, results, list and cancel call. `0` turns the limit off.                                                                                                               |
| `BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS`      | `180000` | 0 to 2147483647                    | Requests held by a provider row's unfinished Anthropic jobs, counting each job's items. `0` turns the limit off.                                                                                                                                                                                         |
| `BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE` | `0`      | 0 to 1000000                       | OpenRouter batch creates in a rolling minute, per provider row. Off until you set it.                                                                                                                                                                                                                    |
| `BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES`  | `0`      | 0 to 1000000                       | Unfinished OpenRouter jobs, per provider row. Off until you set it.                                                                                                                                                                                                                                      |
| `BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS`     | `0`      | 0 to 2147483647                    | Requests held by a provider row's unfinished OpenRouter jobs, counting each job's items. Off until you set it.                                                                                                                                                                                           |

Every numeric setting must be a whole number. The gate is inert, and adds no Redis call to a
request, when it is off, when none of the resolved provider's caps is set, and for a provider whose
family is not OpenAI, Anthropic or OpenRouter, including one with no batch API.

**Where each default comes from.** A default exists only where the provider's own documentation
states a figure that holds for every account, at 90 percent of it, so the gate refuses just before
the provider would. A limit with no documented figure defaults to `0`, which turns it off, so the
gate never enforces a number nobody could source: you read the value from the provider and set the
knob. The figures were read from the providers' pages on 2026-11-26.

| Provider   | Limit                                                    | What the provider documents                                                                                                                                        | Default | Source, and where to read an unpublished figure                                                                                                   |
| ---------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI     | Creates per hour                                         | "You can create up to 2,000 batches per hour"                                                                                                                      | 1800    | [OpenAI batch guide](https://developers.openai.com/api/docs/guides/batch)                                                                         |
| OpenAI     | Queued input tokens per model                            | A per-model budget, read per organization and project in the console. The numbers are not published.                                                               | off     | The limits page of your OpenAI console ([rate-limits guide](https://developers.openai.com/api/docs/guides/rate-limits))                           |
| Anthropic  | Requests per minute                                      | Start 1,000, Build 2,000, Scale 4,000, across all batch endpoints. Evaluation-tier figures are not published.                                                      | 900     | [Anthropic rate limits](https://platform.claude.com/docs/en/api/rate-limits#message-batches-api); for the Evaluation tier, your Anthropic console |
| Anthropic  | Requests queued                                          | Start 200,000, Build 300,000, Scale 500,000. Evaluation-tier figures are not published.                                                                            | 180000  | The same page; for the Evaluation tier, your Anthropic console                                                                                    |
| OpenRouter | Requests per minute, concurrent batches, requests queued | None. Its page "does not list fixed numbers", says limits differ between accounts, and says that when a submit hits one, `error.message` states the current value. | off     | [OpenRouter batch API](https://openrouter.ai/docs/guides/features/batch-api); the `error.message` of OpenRouter's own `429`                       |

Three things to know about those figures:

- **Anthropic's request default is the Start tier.** It is the lowest standard tier, so an
  organization on **Build** raises `BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE` and
  `BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS`, and one on **Scale** raises them further (90 percent
  of its tier's figures: 1800 and 270000 on Build, 3600 and 450000 on Scale). A new organization on
  the Evaluation tier, whose limits are below the standard ones and not published, lowers them to
  what its console shows.
- **Polls count against Anthropic, which is inferred and not yet proven.** Anthropic's page says its
  request limit applies to "all API endpoints" and does not say that a status check is one of them.
  The gate counts each status, results, list and cancel call as one event beside the create's, but
  only to measure: it never refuses one. A bridged job checked every 10 seconds makes about six
  status calls a minute, so on the Start tier roughly 160 open Anthropic jobs use the whole figure.
  The read-only check that would settle it, a status call and a list against a live Anthropic
  account while reading the `anthropic-ratelimit-requests-*` response headers, has not been run.
  If polls turn out not to count, the gate over-counts and refuses a little early, and raising the
  cap or setting it to `0` removes that.
- **A rejected create keeps its event.** Whether OpenAI counts a rejected batch create toward the
  2,000 an hour is not documented, so polyrouter never refunds a create the provider answered: a
  window may over-count for at most one window length, which is the safe side. A create that was
  never made (a lost claim, a budget refusal) is refunded.

**The heal.** Every `BATCH_ADMISSION_HEAL_INTERVAL_MS`, on the bridged poll lane's maintenance
step, the gate reconciles each queue and concurrency count with the unfinished job rows: it adds a
hold a running job lacks (Redis was flushed, or the job began before the gate), removes a hold that
no unfinished job backs once it is more than 60 seconds old, and recomputes the totals. A hold is
released at once when a job ends, so the heal is the backstop for a missed release or a crash. The
request-rate windows are not healed; they age out. The heal runs with the gate on even when no
bridged job exists, and reads nothing when it is off. It reads at most 20000 unfinished jobs at
once: with more it skips that pass and logs `AdmissionRowsTruncatedError`, because a partial read
would drain the holds of the jobs it left out. Until it has run after a Redis flush, the gate
under-counts, which admits as it does without the gate.

What it keeps in Redis is ids and integers only, under the `batch:adm:` prefix, each key with a
lifetime (a window key lives a minute past its window, a queue or concurrency key 72 hours past
its last write or heal). `polyrouter_batch_admission_total`, `polyrouter_batch_admission_refusals_total`
and `polyrouter_batch_admission_used` measure it, and the last lets you alert before a refusal
begins; see [Observability](./batch-bridge.md#observability).

Like the other batch settings, none of these eleven is on the compose allowlist: add a bare key
such as `BATCH_ADMISSION_ENABLED:` to the app service's `environment:` block, as the Compose
pass-through note under the bridge settings above describes. Until you do, a
`BATCH_ADMISSION_ENABLED=false` in `.env` changes nothing on a checkout or installer install.

- **Upgrade:** no migration and no stored or recorded value changes. The gate is on from the first
  boot with the defaults, so a deployment that sends OpenAI more than 1800 creates an hour, or
  keeps more than 900 requests a minute or 180000 queued requests at Anthropic, may see
  `429 batch_provider_limit` near those figures. That includes an Anthropic account on Build or
  Scale, whose real limits are higher, until you raise the two Anthropic caps. A job that was
  already running is added to the counts by the first heal. Set `BATCH_ADMISSION_ENABLED=false` to
  remove the gate and keep the behaviour of the previous release; the heal then reads nothing
  and the three metrics stop moving.
- **Rollback:** nothing to run. An older image has no gate and ignores the keys, which expire by
  themselves, a window's within its length plus a minute (an hour at most) and a queue's within 72
  hours.

### The Batches page

The dashboard's **Batches** page lists your batch jobs: the ones you submit to `/v1/batches` and
the ones the [batch bridge](./batch-bridge.md) makes for an agent's request. For the bridge it
also draws three surfaces above the table, and an origin filter. Each figure is read from what
polyrouter has stored, and a figure that cannot be read says so: it reads as unknown, never as
zero or as "nothing".

- **Held for agents** is what the bridge holds right now: the jobs running, the jobs that
  finished and are waiting to be collected by the agent's next retry, and the requests between two
  entries of a tier, with the age of the oldest running job and the counts of each entry. Its one
  amount is a ceiling, `≤ $0.84 reserved, not spent`, and never a charge. A job the bridge no
  longer holds stays a row of the table and is not counted here.
- **Wait by entry** is how long a bridged turn took on each entry of a tier: the median (p50), the
  p90 and the longest, over the **completed** turns of the jobs submitted in the range you pick
  (24h, 7d or 30d). The time is **as polyrouter observed it**: from the job's submission to the
  poll that saw it finished, so it can run one bridged poll interval
  (`BATCH_BRIDGE_POLL_INTERVAL_MS`) longer than the provider's own figure. A percentile appears
  only from 10 completed turns; below that the row shows the count, the longest and "too few turns
  for percentiles". Beside them the row counts the jobs still open (with the oldest one's age), and
  those failed, expired or cut at their deadline, so slow jobs that have not finished are not
  hidden by the ones that have.
- **Cost and a synchronous estimate** puts two figures side by side over the completed bridged
  turns of that range: **Recorded batch cost**, and the **same tokens at synchronous rates**,
  marked as an estimate. The estimate prices the token counts each turn recorded, including the
  cache reads and writes, at the provider's synchronous rates **as snapshotted when the job was
  submitted**. It is computed once, when the job settles, and is never recomputed against current
  prices. It is stored on the job only: it never reaches the cost ledger, a budget, a limit or a
  metric. A synchronous call would have had its own cache behaviour, so it is an estimate and not
  what those turns would have cost, and the card draws no difference, ratio or percentage between
  the two figures. A turn that cannot be compared is counted and says why (no synchronous rate was
  recorded, or its usage or a rate is unknown or estimated), and a line says how many compared turns
  used an estimated rate. A job submitted before this release has no snapshot and reads "not
  compared".
- **Charged for answers no agent received**, under that card's comparison, is the spend on bridged
  jobs whose answer never reached an agent: results nobody collected, and jobs charged at an
  estimate without a result. A finished job still waiting for its agent's retry is not counted
  here; it is in the held band.

The origin filter has three choices, **All**, **Bridged** and **API**. The server applies it, so a
matching job beyond the newest 50 is still found, and the header count follows it. The surfaces
above the table show for All and Bridged and are hidden for API, and when the bridge has had no
activity in the range they collapse to one line. The choice is kept while you move between pages
and is forgotten when the account changes. A terminal bridged job whose answer never reached an agent
carries **Never delivered** under its **Bridged** marker, so each one can be found in the table. A
bridged job's cost cell and failure line say what was charged: for a job that ended without a
completed item they show what the ledger charged, with "charged at an estimate" when that amount
is one.

The band polls about every 15 seconds and the summary about every 30, while the page is open and
visible, and both refresh when a bridged job changes. A figure older than 45 seconds, or one whose
refresh failed, stays on screen with `as of 14:02 · stale` and a Retry.

- **Upgrade:** one additive migration, `0054_spooky_speed_demon`, adds seven nullable columns to
  `batch_job` (the synchronous rate snapshot, its source and the stored estimate), three CHECK
  constraints and the index `batch_job_owner_terminal_submitted_idx`, which serves the page's job
  list. There is no backfill: jobs submitted before it read "not compared" and keep the cost
  they were settled at.
- **Rollback:** an older image ignores the new columns, so there is nothing to run. Jobs it
  submits or settles carry no estimate and read "not compared" after you upgrade again.

### Optional: the semantic embedder (Layer 2 foundation)

The optional semantic stack embeds request text locally (CPU ONNX, ~5–20 ms)
so the auto-router can classify what the structural layer finds ambiguous.
It is **never part of the baseline install**: the runtime is an optional peer
dependency and no model ships in the baseline image (CI asserts this). The
routing behavior that consumes it arrives with the semantic-routing
capability; a **batteries-included `-semantic` image variant** (runtime +
reference model pre-baked) ships with the semantic dashboard change.

#### Batteries-included: the `-semantic` image (zero setup)

Every tagged release also publishes a multi-arch `-semantic` image with the
ONNX runtime **and** the reference embedding model
(`sentence-transformers/all-MiniLM-L6-v2`, Apache-2.0, 384-dim) baked in at
build time. **The image presets only `SEMANTIC_MODEL_PATH` — the model half.**
The layer's capability is a pair, so the dashboard's L2 row stays "off
instance-wide" (and names which half is missing) until `ROUTING_AUTO_LAYERS`
also lists `semantic`. Nothing is downloaded at runtime. The zero-setup path
is the overlay compose, which sets that env for you:

```sh
docker compose -f docker-compose.yml -f docker-compose.semantic.yml up -d
```

Running the published image directly? Set the flag yourself — otherwise L2
stays off even though the boot log shows the embedder loading:

```sh
docker run … -e ROUTING_AUTO_LAYERS=structural,semantic,cascade \
  ghcr.io/izzoa/polyrouter:latest-semantic
```

The baseline image is unchanged — it carries no ONNX runtime and no model
files, and CI gates that on every build. The model's weights are the glibc
build's only reason for a Debian base (the runtime's prebuilt binaries do not
run on Alpine/musl).

**Bring your own model:** mount a bundle over the baked one and repoint the env
— the same fail-fast boot contract applies:

```sh
# in .env
SEMANTIC_MODEL_DIR=/abs/path/to/your/bundle   # holds model.onnx + vocab + manifest.json
SEMANTIC_MODEL_PATH=/app/models/custom
# then uncomment the `volumes:` mount in docker-compose.semantic.yml
```

To enable it on a source install instead:

```sh
npm install onnxruntime-node@1.27.0        # the optional peer, exact-pinned
```

Then set BOTH the model path and the capability flag (`semanticAvailable`
requires the layer token as well as a loaded bundle):

```sh
SEMANTIC_MODEL_PATH=/path/to/models/minilm
ROUTING_AUTO_LAYERS=structural,semantic
```

The **model bundle** directory looks like:

```
models/minilm/
  manifest.json    # the v1 bundle contract (below)
  vocab.txt        # WordPiece vocabulary, one token per line
  model.onnx       # the embedding model (MiniLM/bge-small class, 384-dim)
```

```json
{
  "schemaVersion": 1,
  "tokenizer": {
    "type": "wordpiece",
    "vocabFile": "vocab.txt",
    "lowercase": true,
    "unkToken": "[UNK]",
    "clsToken": "[CLS]",
    "sepToken": "[SEP]",
    "padToken": "[PAD]",
    "maxTokens": 256
  },
  "model": {
    "file": "model.onnx",
    "inputNames": {
      "inputIds": "input_ids",
      "attentionMask": "attention_mask",
      "tokenTypeIds": "token_type_ids"
    },
    "outputName": "last_hidden_state",
    "outputKind": "token_embeddings",
    "dims": 384,
    "pooling": "mean",
    "normalize": true
  }
}
```

Boot semantics: unset path → module absent, zero overhead; valid bundle →
load + warmup at startup (requests never pay first-inference JIT); broken
bundle → **boot fails fast** naming the file and reason (an explicit opt-in
never runs silently degraded). Nothing is fetched over the network at boot or
runtime. A request's embedded text and vector are never logged or persisted; the opt-in
learning loop stores only cohort-aggregated sums, never a single request's embedding.

**What the module enables** (all local; each opt-in per tenant in the dashboard): Layer-2
band classification for the requests Layer 1 finds ambiguous; the optional learning loop
that adapts its centroids from recorded cascade outcomes; and the **semantic workload
source** — `research` / `writing` detection for structural-`none` `auto` requests (see
[Workload routing](routing.md#workload-routing)). The workload anchors are plain bundled data in the
package — no extra files, nothing downloaded — and boot behind their own readiness check,
so the auto-layers view reports "semantic workload" separately from L2 and names what is
missing. Rails: `SEMANTIC_WORKLOAD_MARGIN` / `SEMANTIC_WORKLOAD_MIN_SIM`.

### Optional: Apprise notifications

```bash
docker compose -p polyrouter-selfhost --profile apprise up -d
```

and add **both** lines to `.env` (the SSRF guard requires an allowlist entry for a
private-range host; the port bound is optional but keep it — by design, spec §10.1):

```bash
APPRISE_API_URL=http://apprise:8000
NOTIFY_ALLOWED_ENDPOINTS=apprise,172.28.5.0/24,8000
```

The compose network is pinned to `172.28.5.0/24` so that CIDR is deterministic;
change both places if it collides with your network.

### Notification emails and their links

Emails are sent as both plain text and branded HTML — a text-only client sees
the same wording it always did; an HTML client gets a laid-out message with a
button through to the relevant page (a provider alert opens Providers, a budget
alert opens Limits, and so on). The layout is deliberately **asset-free**: no
images, web fonts, or externally hosted anything, so it renders identically on
an instance that isn't publicly reachable and triggers no remote fetches.

**Those buttons appear only when `APP_URL` is an address your recipients can
actually reach.** With the default (`http://localhost:3001`) the link is omitted
entirely rather than sending a `127.0.0.1` URL that would be dead in someone's
inbox — or worse, on a phone, resolve to the phone. Setting `APP_URL` to a
loopback value explicitly does the same thing; that is deliberate, not a bug.

| `APP_URL`                                                  | Links in email                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| unset, or `http://localhost:3001` (default)                | omitted                                                                   |
| any `localhost` / `127.0.0.1` / `[::1]` value              | omitted                                                                   |
| `http://192.168.1.50:3001`, `http://polyrouter.local:3001` | **yes** — a LAN address is often exactly right for a self-hosted instance |
| `https://polyrouter.example.com`                           | **yes**                                                                   |
| a value carrying credentials, or a non-`http(s)` scheme    | omitted (it is never rendered as a link)                                  |

Two practical notes: the value is read **at boot**, so restart after changing it
(`docker compose -p polyrouter-selfhost up -d`); and only the _origin_ is used, so
an `APP_URL` with a path (`https://host/polyrouter/`) produces links at the domain
root. Serving the dashboard under a subpath is not currently supported for email
links.

Chat channels (Apprise) additionally carry a per-event severity, so a
provider-down or budget-block notification is visually distinct from an
informational summary at the target, with the page link on its own line.

### Agent health alerts

Two alerts watch one agent at a time, for unattended jobs that stop calling or call and fail. Both
are off until you ask for them, and **neither reaches a channel until you subscribe it**: tick
**Agent silent** and/or **Agent failure spike** on a channel in Settings. Existing channels are not
subscribed for you.

- **Agent silent.** Pick **Silence alert** on the agent's row on the Agents page (30 minutes to 7
  days), or `PUT /api/agents/:id/silence-alert` with `{ "afterMinutes": 90 }` (5 to 43200, or `null`
  to turn it off). "Silent" means **no authenticated request** from the agent's key for that long,
  measured from its last one, or from its creation if it never made one. A call that only lists
  models (`GET /v1/models`) counts, so a health ping can hide a dead job, and so does a request
  refused by the agent's own rate or concurrency limit. A long silence is repeated at most once a
  day. `NOTIFY_AGENT_SILENT_SWEEP_MS=0` switches the check off for the whole instance: thresholds
  can still be set, but nothing is sent.
- **Agent failure spike.** Set `NOTIFY_AGENT_FAILURE_THRESHOLD` (for example `5`); an agent whose
  failed requests reach it within `NOTIFY_AGENT_FAILURE_WINDOW_MS` (1 hour) is announced once per
  window. It counts exactly what the owner-wide `NOTIFY_FAILURE_THRESHOLD` alert counts: live proxy
  requests that end in an error. **Not counted**, even when the request log shows an error: failed
  batch jobs, [batch-bridge](./batch-bridge.md) turns, and a cascade whose cheap model rejects the
  request as invalid or for legal reasons (`451`). A client that disconnects is not counted either,
  and a request refused by a limit is not an error. The owner-wide alert itself is unchanged.

Both alerts carry the agent's name and a number, never a key, a prompt or an error text.

### Operations

- **Upgrade:** pull/re-download the source, then `docker compose -p polyrouter-selfhost up -d --build` — or, on the prebuilt image, `docker compose -p polyrouter-selfhost pull && docker compose -p polyrouter-selfhost up -d`. Migrations run on boot either way.
- **Backup:** the `polyrouter-pg` volume is the data; `docker compose exec postgres pg_dump -U polyrouter polyrouter > backup.sql`.
- **Backups, WAL and the bridge digest:** a [batch-bridge](./batch-bridge.md#privacy) request is found again by a keyed HMAC-SHA256 digest of its body (`batch_job.bridge_key`), the one prompt-derived value polyrouter stores. It is erased (set to NULL) one resubmission window, `BRIDGE_RESUBMIT_WINDOW_MS` (1 hour by default), after the job's claim closes, so it lives about 75 minutes after delivery and at most about two days from submission. Erasing the column does not rewrite a Postgres write-ahead log, a replica or a backup taken earlier: **the digest stays in WAL, replicas and backups for as long as your retention keeps them.** polyrouter never writes it to a log line, a metric label, an error or an API response. The exception is yours to avoid: Postgres `log_statement`, `log_min_duration_statement` and `auto_explain` record bind parameters, the digest included, when you turn them on. All three are off by default; leave them off, or treat the Postgres log as holding digests, if you enable one.
- **A provider URL is refused:** the message after `base_url failed SSRF validation` says why. A lookup failure (`EAI_AGAIN`, `ENOTFOUND`) is about the DNS the **container** uses, not your browser's: compare `docker exec <container> cat /etc/resolv.conf` with a lookup from inside it. A non-public address for a public host usually means a proxying or split-horizon DNS server is answering the container. Under `MODE=cloud` the message carries no reason.
- **Stop/restart:** in-flight streaming responses are drained on `docker stop` — new inference is refused and the app waits up to **15s** for open streams to finish (`streamDrainDeadlineMs`), aborting any still running at that deadline; Compose separately allows 45s (`stop_grace_period`) before SIGKILL. Deploys don't sever live completions that finish within the drain window. Every refused request (a batch results read included) is a `503` carrying `Retry-After` (`PROXY_DRAIN_RETRY_AFTER_S`, default 60) and `x-should-retry: true`, so SDKs and agent harnesses retry after the restart instead of failing the turn. A [batch-bridge](#batch-bridge) request still waiting for its result is released at drain start rather than drained, and its job is never cancelled.
- **One app replica only:** boot migrations take no advisory lock — do not `--scale app`. The dashboard's live event stream also fans out **in-process** for this reason; multi-instance fanout (Redis pub/sub) is a documented graduation, not a supported topology today.
- **Reverse proxies must not buffer `/api/events`.** The dashboard receives live updates over Server-Sent Events on that one path. polyrouter already sends `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-transform` and heartbeats every 25s (under the usual ~60s idle-reap), but if you front it with nginx/Traefik/Cloudflare you may need to disable response buffering and raise the read timeout for it (nginx: `proxy_buffering off;`). If the stream is blocked the dashboard says **Polling** instead of **Live** and keeps working on its normal refresh — you lose push, never function.
- **Verify an install:** `scripts/selfhost-smoke.sh` runs the end-to-end smoke pass (health, admin bootstrap, live-stream drain, metadata-only persistence) against a throwaway stack.
- **Compliance note:** using flat-rate consumer _subscriptions_ (ChatGPT Plus, Claude Max) programmatically likely violates those providers' ToS — polyrouter supports the provider kind but surfaces the risk. Coding-plan API keys (OpenCode Go, MiniMax M Plan, Kimi Code, Z.ai GLM Coding Plan) carry their plan's own terms risk, stated per plan when you connect ([below](#subscriptions-api-key-presets)); pay-per-token API keys and local models don't carry subscription terms risk.

### Subscriptions (OAuth)

Subscription providers can connect through a guided **OAuth wizard** instead of pasting a
token by hand: pick a preset (**Claude Pro/Max** or **ChatGPT Plus/Pro**), sign in at the
provider's link, and paste the redirect URL — or the `code#state` string it shows — back
into the dashboard. polyrouter verifies the `state`, exchanges the code (PKCE), and stores
the access + refresh tokens **encrypted at rest**. Tokens renew **in the background**, safe
across multiple requests and instances:

- **Near expiry** — a scheduled sweep (every 15 minutes) renews any sign-in within an hour of
  expiring, so an idle provider never lapses; a request arriving first renews it on the spot.
- **Daily liveness check** — each sign-in is also re-verified about once a day, so a grant the
  provider has **revoked** turns into "reconnect" on its own, without waiting for traffic to
  hit it. These checks are budgeted per sweep, so a first deploy (when nothing is marked
  verified yet) spreads them over several sweeps instead of dialling every provider at once.
- **A live 401** — when the provider rejects a sign-in that should still be valid, polyrouter
  makes **one** background renewal attempt (at most once per 10 minutes per credential); the
  rejected request itself falls back through your chain exactly as before.

The sweep only ever calls each provider's **token endpoint** — it never sends a model request,
so it spends none of your plan.

**Models come from the provider, never from polyrouter.** Both presets list their models from
the provider's own authenticated catalog, and **Test is that listing** — it names no model, so a
model the provider retires can never turn Test red. The daily model-list refresh
([below](#model-lists-stay-current)) keeps subscriptions current like every other provider.

Every OAuth card has a **Reconnect** action at any time (not only after a revoked sign-in): it
reopens the connect wizard and renews the same provider in place, keeping its models and routing
entries. The card shows one status line — the most recent of your
last check (Test, Sync) and what live traffic observed — with the reason and how long ago.

Honest caveats:

- **These integrations ride undocumented contracts.** The OAuth endpoints and what the
  provider accepts from subscription tokens are ecosystem-known, not published APIs — the
  provider can change them at any time. Each preset ships enabled only after its own live
  verification — both passed on 2026-07-18 (`scripts/verify-claude-oauth.md`,
  `scripts/verify-chatgpt-oauth.md` record the runs and the pinned constants);
  failures surface as a clear provider error. A subscription preset may declare a client
  identity; it is sent only after you turn on that provider's identity-imitation switch
  (off by default), and doing so likely violates the provider's terms.
- **Upgrading existing Claude and ChatGPT connections.** From this release their traffic
  announces `User-Agent: polyrouter/<version>` instead of the HTTP library's name. An
  upstream could single that out; if one rejects it, the rejection shows as the provider
  error on the connection's card.
- **ChatGPT specifics:** the ChatGPT preset speaks the backend's **Responses API** with
  `store: false` on every call (nothing is retained server-side by request), and any
  reasoning items the backend emits are **dropped, never persisted or replayed** — a
  deliberate metadata-only trade that can reduce multi-turn tool-use quality on
  reasoning-heavy models. The backend also **rejects `max_tokens` and sampling
  parameters** (`temperature`/`top_p`) — requests through this provider ignore them
  (verified live; usage is flat-rate, so no billing surprise), and it only serves
  streaming upstream (polyrouter buffers transparently for non-streaming clients). The one
  control it does carry is the **reasoning effort**. When probed (2026-12-21), the models tried
  accepted `low`; `gpt-6.2-sol`, the one swept, accepted `low` to `max` and refused `none` and
  `minimal`; the API refused `ultra` and `persistent`. polyrouter sends the closest value the model
  accepts. An Anthropic client's `output_config.effort` reaches these models only when the model's
  levels are known, and `thinking` is not translated
  ([Reasoning effort](./routing.md#reasoning-effort)).
- **The ToS compliance note above applies** — pair a subscription with a pay-per-token
  fallback provider.
- **The card's Terms risk notice can be dismissed once per provider.** Its `×` records the
  acknowledgment on the server, so it stays gone on every browser; the add-provider dialog still
  states the risk, and changing the provider's kind away from subscription and back shows it
  again.
- **Key rotation:** changing `PROVIDER_CREDENTIAL_KEY` invalidates stored credentials;
  OAuth-connected providers will then ask to be reconnected.

### Client versions

**Settings → Client versions** shows the effective version, its source, and the last
successful resolution for each of the two tracked clients. The ChatGPT catalog uses the
Codex version for Test, Sync models, and scheduled model refresh. Kimi and Z.ai use the
Claude Code version when a provider has client identity imitation enabled.

New and upgraded instances start in **Pinned** mode. This uses the bundled versions and
keeps npm lookups off. A self-host administrator can enable **Latest** to use fresh stable
releases from the npm registry. The registry receives this instance’s IP address and
polyrouter’s User-Agent. Requests carry no provider, account, credential, model, or inference
data. Results are shared between replicas for roughly a day. If the registry is unavailable,
polyrouter uses a fresh cached version while it lasts. It uses the bundled version if the
cache is unreadable or expired. Mode changes reach other replicas during their next refresh,
typically within 30 seconds.

`CHATGPT_CATALOG_CLIENT_VERSION` and `CLAUDE_CODE_CLIENT_VERSION` take precedence in either
mode. Set each override to three dot-separated decimal parts of one to four digits each.
`CLIENT_VERSION_RESOLUTION_ENABLED=false` forces Pinned mode and disables the control.
Cloud mode also forces Pinned mode.

### Subscriptions (API-key presets)

Four coding plans connect with a **static API key** instead of a sign-in: **OpenCode Go**,
**MiniMax M Plan**, **Kimi Code** and **Z.ai GLM Coding Plan**. On **Add provider** →
**Subscription**, the dialog widens into one list of every plan — the sign-in plans (Claude,
ChatGPT) under **Sign in with your account**, the four coding plans under **Coding-plan API
key** — with the chosen plan's detail beside it. Choose a plan, keep or change the region
(MiniMax, Kimi and Z.ai each have an international and a China host; the first is preselected
and its host is shown), paste the key, and press **Connect** (the button names the plan). On a phone the list
and the detail are two steps. The endpoint and protocol are
pinned by the preset, so there is no URL to type or mistype, and the key is stored
**encrypted at rest** and never shown again. Then **Sync models**: the preset carries no model
ids, the models come from the provider's own listing, and Test is that listing.

- **Terms risk is stated per plan.** The list names each plan's level (low, medium or high),
  and its detail shows a plain summary of the provider's terms and a link to them. OpenCode Go and MiniMax allow
  other clients. Kimi Code is meant for interactive use and forbids reverse-proxy sharing,
  non-interactive automation and altering its client identity. **Z.ai is high risk:** its
  terms forbid aggregate and proxy use unless you hold a separate written agreement, so
  Connect needs you to tick an acknowledgement (the server enforces it too).
- **Dismissing the card's Terms risk notice.** After connecting, the provider's card repeats
  the terms risk in a caution notice. Its `×` dismisses it for that provider; the server records
  the acknowledgment, so it stays gone on every browser and device.
- **A key-type warning, never a block.** A key that does not match the plan's expected
  prefix shows a caution that it may be a pay-as-you-go key, which bills your account balance
  instead of the plan. You can still connect.
- **Locked endpoint, editable everything else.** Edit shows the endpoint, kind and
  protocol read-only. You can rename, rotate or clear the key, and change timeouts and
  auto-prune. To change region, delete the provider and connect again.
- **Honest User-Agent by default.** Every call announces `User-Agent: polyrouter/<version>`.
  Kimi Code and Z.ai also declare an optional **Claude Code** identity that is sent only when
  you turn on that provider's **identity imitation** switch — in the plan's detail when you
  connect it, or later in Edit (off by default either way; it warns and asks you to confirm,
  and likely violates the provider's terms). If a region only
  works with imitation, its list entry and detail say so and the preset is rated high risk.
- **Cost.** A plan is a flat fee, so polyrouter does not price its requests. Every request
  served by a subscription provider (these four plans, Claude and ChatGPT, and **Other
  subscription**) is recorded at **cost 0** against zero unit prices, labelled `included`,
  whatever the model, the host or the cache use. It is never priced from the bundled catalog
  or a listed price, never an API-equivalent figure and never an unknown cost, and it adds
  nothing to cash spend or cash budgets. It reads as the bare word `included` in the Requests
  table, the request inspector and the Providers card, and the API-equivalent value of plan use
  is no longer recorded for new rows (a "what is my plan worth" figure is a separate
  follow-up that does not exist yet). Requests recorded **before** you upgraded keep their
  API-rate cost and price source, are never recomputed, and still count in `subscriptionSpend`
  on the API. **A key pasted into "Other subscription" records 0 whatever it actually
  bills**, so a metered key mislabelled as a subscription understates your spend: use an
  API-key provider for anything billed per token. Subscription use has no budget either: a
  cash budget never counts it, and the plan-usage windows ([below](#plan-usage-on-the-card))
  are display only.
- **Every plan is listed, and none has had a live run yet.** All four presets and their
  regions are offered on every install. Their pinned endpoints follow each provider's
  documentation, but some details (a listing path, a token-cap field, the China hosts) have not
  been confirmed with a real key, so if one is wrong, **Test** or **Sync models** reports a
  typed provider error naming the failure — nothing is ever sent to any host other than the
  pinned one. The runbooks (`scripts/verify-opencode-go-key.md`,
  `scripts/verify-minimax-key.md`, `scripts/verify-kimi-key.md`, `scripts/verify-zai-key.md`)
  are optional QA for confirming them with your own key; a region found broken is withdrawn in
  a release, and rows already connected from it keep working. **Other subscription (paste a
  credential)** stays available for anything else.
- **The compliance note above applies**: pair a plan with a pay-per-token fallback.

#### Plan limits and pauses

A coding plan answers with its own error when it runs out of allowance, and polyrouter reads
that error instead of treating it as a generic rate limit. This applies to the key presets only:
the classification keys on the provider's documented error codes or message templates, on the
preset's pinned host, and never on a URL you typed. There are four kinds:

| Kind                                                  | What the provider said                                                     | What polyrouter does                                      |
| ----------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| Plan usage limit reached (`quota_exhausted`)          | The 5-hour, weekly, monthly or credit allowance is used up                 | Pauses that provider                                      |
| Provider throttled the account (`risk_control`)       | A fair-use, concurrency or risk-control limit that usually needs an appeal | Pauses that provider                                      |
| No active plan for this key (`plan_inactive`)         | The plan expired or was cancelled, or the key is not a plan key            | Pauses that provider                                      |
| Plan does not include this model (`plan_entitlement`) | The plan's tier excludes the requested model                               | Falls back, no pause: other models on the plan still work |

- **A pause skips the provider, then the request moves on.** While a provider is paused, every
  chain that lists it skips it without contacting it and tries the next member, exactly as a
  fallback does. If every member is paused, the request fails at once with `429
plan_quota_exhausted` or `429 plan_risk_control` (HTTP 429, as `rate_limited` was), or
  `502 plan_inactive`. Clients that branch on the status see no change; clients that read the
  `code` see the new, more specific one. polyrouter never waits out a pause.
- **A recognised exhaustion no longer raises `provider_down`.** These failures do not count
  toward the circuit breaker, so a plan that is simply out of allowance does not trip the
  breaker or send a provider-down notification. A genuine outage (a 5xx, a timeout, a refused
  connection) still does.
- **How long.** If the provider states when the allowance resets, polyrouter pauses until then
  (Z.ai states it in the message; a `Retry-After` is honoured as well). Otherwise it uses a
  default: 15 minutes for a short window (5 hours), 60 minutes for a long one (weekly, monthly,
  credit), 30 minutes for a risk-control throttle, 60 minutes for an inactive plan. Every pause
  is held between 1 minute and 7 days, so a malformed time can neither cause a retry storm nor
  park a provider for weeks. The pause is shared through Redis, so every polyrouter instance
  agrees on it, and it never outlives its end time.
- **The card says so.** A paused provider's card shows one amber line that leads with the account
  condition and the time, for example `Plan usage limit reached — resets at 18:00 UTC`, or
  `… polyrouter retries at 18:00 UTC` when polyrouter chose the time. The line returns to the
  provider's health at that time without a reload. The Request inspector's route trace marks a
  skipped member `skipped — plan paused (provider not contacted)`.
- **Resume now** lifts a pause at once, from the card. For a risk-control pause it asks first:
  sending again early may make the provider restrict your account further, so the dialog
  explains that and commits with **Resume provider**. Test and Sync models still call a paused
  provider, which is how you check it. If the shared store is unreachable the lift answers 503
  and says so, rather than reporting a resume that did not happen.
- **Rotating the key lifts the pause**, because a new key may belong to another plan. Deleting a
  provider does not need to: its pause expires within 7 days and the id is never reused.
- **What is classified.** Z.ai, MiniMax and Kimi Code in their international regions, and Kimi
  Code's China region (its error reference uses the same English messages). **OpenCode Go
  has none** until a real error response is captured. **The Z.ai and MiniMax China regions
  have none either**: their error references are in Chinese or on separate documentation, so
  their shapes are unverified; their errors keep the generic mapping (a 429 is a plain
  `rate_limited`), as does an "Other subscription" row, a drifted base URL and any OAuth row.
- **Kimi's membership 403 stays a plain permission failure.** "We're unable to verify your
  membership benefits at this time" is documented as transient (it says to wait and retry), so
  it is not read as a plan problem.
- **Kimi's "engine is currently overloaded" 429 reads as unavailable**, because Kimi documents it
  as unrelated to your quota. There is one open question: community reports say Kimi also sends
  an overload answer, or a 403 "only available for Coding Agents", to a User-Agent that is not
  on its allow-list, and polyrouter's honest `polyrouter/<version>` User-Agent may be one of
  them. The runbook (`scripts/verify-kimi-key.md`, "Error-shape evidence") records whether that
  happens, and if it does the label will change in a later release. This is not decided here.
- **Not covered yet:** a notification when a plan pauses, and reading a provider's `Retry-After`
  header for providers without a preset (the `Retry-After` polyrouter sends your client comes from
  its own breaker and pause state). How much of a plan's allowance is left is shown on the card, as described
  next.

#### Plan usage on the card

A subscription card can show one neutral usage line, for example `5h 2% · resets 14:00 · weekly
74% · resets Mon 09:00 · as of 13:41 UTC`, and under it one small chart per limit window (5-hour,
weekly, …): the used percent on a fixed 0–100% axis across the window, with the reset marked by a
dashed line. A window with no reading yet shows an empty track labelled `no reading yet`, never a
line at 0%. It is display only: it never changes routing, the fallback order, the circuit
breaker, a plan pause, health, cost, budgets or notifications, it is never forwarded to your
agents (the quota headers are read here and not passed on), and missing or stale data blocks
nothing. polyrouter stores only parsed numbers and enums, never a header or a response body: the
current snapshot in Redis (it expires within 32 days) and a 35-day history in Postgres. A Redis
flush shows `unknown` until the next response or read. A figure that is not known reads
`unknown`, never `0%`.

Where the numbers come from:

| Plan                         | Source                                                                                                         | Refresh usage and schedule |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Claude Pro/Max               | The `anthropic-ratelimit-unified-*` headers on replies, and `https://api.anthropic.com/api/oauth/usage`        | Yes                        |
| ChatGPT Plus/Pro             | The `x-codex-*` headers on replies, and `https://chatgpt.com/backend-api/wham/usage`                           | Yes                        |
| OpenCode Go                  | `usage.opencode.billing_source` on replies (the billing state only), and `https://opencode.ai/zen/go/v1/usage` | Yes                        |
| MiniMax M Plan (intl)        | `https://api.minimax.io/v1/token_plan/remains`                                                                 | Yes                        |
| Kimi Code (intl)             | `https://api.kimi.ai/coding/v1/usages`                                                                         | Yes                        |
| Kimi Code (China)            | `https://api.kimi.com/coding/v1/usages`                                                                        | Yes                        |
| Z.ai GLM Coding Plan (intl)  | `https://api.z.ai/api/monitor/usage/quota/limit`                                                               | Yes                        |
| Z.ai GLM Coding Plan (China) | `https://open.bigmodel.cn/api/monitor/usage/quota/limit`                                                       | Yes                        |

The MiniMax China region has no usage endpoint, so it shows nothing. An "Other subscription" row,
a pay-as-you-go row on a preset's host and a row whose endpoint no longer matches its preset show
no usage line, no chart and offer no refresh.

- **Passive capture costs nothing.** Claude, ChatGPT and OpenCode Go usage is also read from the
  replies of requests you already send, from **Test** and from a manual **Sync models**. The
  scheduled daily model-list refresh captures nothing. Each instance writes a provider's snapshot
  only when a whole-percent figure, a reset minute or the billing state changes, or at most once a
  minute while traffic continues, so a steady stream makes no extra Redis call.
- **Usage is read on a schedule, about every 15 minutes.** One instance at a time (a BullMQ
  repeatable job in Redis) reads the usage endpoint of each subscription provider in the table
  whose schedule switch is on, that needs no reconnect and whose endpoint still matches its preset:
  at most 40 providers per tick, 4 at a time, resuming where the last tick stopped. OAuth providers
  get their access token through the usual token refresh. The schedule never runs on the request
  path, in the OAuth token sweep or in the catalog refresh.
- **Refresh usage is attended and rate limited.** Every plan in the table has the button on its
  card. A press and a scheduled read claim the same **5-minute cooldown shared through Redis**
  before they call, so two presses, or a press and a tick (even on two instances), make one read,
  a failed read still uses the cooldown, and a usage endpoint's own `Retry-After` extends it (to at
  most one hour). If Redis is unreachable a press is refused (503) and the tick ends, rather than
  reading unthrottled. The read is a plain `GET` of the endpoint in the table with your key or OAuth
  token and `User-Agent: polyrouter/<version>`: it never sends the imitation identity, whatever the
  provider's switch says. Claude's read adds only `anthropic-beta: oauth-2025-04-20`, and
  ChatGPT's only the account's own `chatgpt-account-id`. ChatGPT's answer carries your email and
  account ids; only the numbers are kept.
- **Turn the schedule off per provider.** Edit → **Check plan usage on a schedule** (on by
  default). Off, the schedule skips that provider and its history stops growing, while Refresh
  usage still works. Over the API it is `checkPlanUsage` on `PATCH /api/providers/:id`.
- **Claude's and ChatGPT's usage endpoints are undocumented account endpoints.** Reading them on a
  schedule is an unattended read with your sign-in, and both providers restrict automated use of a
  consumer plan: OpenAI's help page for ChatGPT Pro prohibits "automatically extracting data". The
  cadence is low (Codex's own app polls every 60 seconds) and a read never spends plan quota, but
  if you do not want it, turn the schedule off for that provider. Whether either endpoint accepts
  polyrouter's own User-Agent has not been checked live: if one refuses, its chart shows
  `no reading yet` and Refresh usage shows the failure.
- **Every usage endpoint ships enabled, and a broken one is withdrawn.** A wrong pinned shape
  reads as `unknown` or a typed failure, never as `0%` and never as a call to another host. The
  live checks in `scripts/verify-plan-usage.md` (9.1 to 9.8) are optional QA; 9.9 withdraws an
  endpoint found broken. The per-preset `verify-*-key.md` runbooks remain the connect-time checks.
- **A 35-day history behind the charts.** After its reads, each tick records one sample per
  window from the merged snapshot (so readings from your traffic count too) in the Postgres table
  `plan_usage_sample`: the window, used percent, reset and observation time, nothing else.
  Samples older than 35 days are deleted, deleting a provider deletes its samples, and there is no
  backfill: the history starts at upgrade. `GET /api/providers/:id/plan-usage/history` returns
  each window's samples over its current span, for the provider's owner only.
- **Numbers are account-wide.** A plan's allowance is per account and shared with every other tool
  you use on it, so the line shows what the provider reports for the account, never polyrouter's
  share. Two providers on one account each keep their own snapshot, history and cooldown.
- **"Now billing extra usage."** When a reply says the plan has spilled into paid overflow
  (Claude usage credits, OpenCode Go's balance) the line says so; for ChatGPT, where this is an
  inference from a full window and credits on the account, it says credits _may_ be in use. The
  billing state comes from replies only; a usage read never changes it. A request served while
  the plan overflows is still recorded at cost 0 and `included`, so that overflow cash is not
  in your reported spend, not metered by your cash budgets and not in the weekly spend summary:
  polyrouter does not record it, and the provider's own billing is where it shows.
- **Rotating a key or reconnecting starts from unknown.** Changing the credential, or reconnecting
  an OAuth provider, discards its snapshot (the new credential may belong to another account) and
  ignores any read still in flight from the old one. The refresh cooldown is kept, so re-sending
  the same key never skips it.
- **Kimi's terms and its 403.** Kimi Code forbids reverse-proxy sharing and non-interactive
  automation, and Moonshot has not answered whether a third-party reader of the usage endpoint is
  acceptable (kimi-code#2937). The 5-minute cooldown and the 15-minute schedule are the
  conservative reading; turn the schedule off for a Kimi provider to read only when you press.
  Kimi can also answer **403 when a plan is used up**, so an exhausted Kimi plan may show the
  credential-style status line beside a full usage line (the plan-limit classification above
  reads Kimi quota texts on a 429 only), and a refused Kimi usage read is worded as ambiguous: the
  plan may be used up or the key may lack access.
- **Z.ai's terms.** Z.ai's terms forbid aggregate and proxy use without a separate written
  agreement. The usage read is a single account-level `GET`, on a press or about every 15 minutes,
  and the high-risk acknowledgement that Connect asks for still applies.

### Custom endpoints and billing

A **Custom endpoint** is an OpenAI- or Anthropic-compatible endpoint you add yourself. Its models
are priced one of three ways, chosen once on the provider (the **Billing** control on its card
and **Edit** form, or `billingMode` on `POST /api/providers` and `PATCH /api/providers/:id`) and
applied to **every** model it has, including a model a later sync adds, with no per-model action:

| Billing                 | Choose it when                                                                      | What a request records                                                                                       | Reads as                |
| ----------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------- |
| **Per token** (default) | The endpoint bills per token                                                        | As before: the model's own price if you set one, else the catalog price, else an estimate or an unknown cost | Its price, or `unknown` |
| **Flat-rate plan**      | The endpoint sells a flat-rate token plan, a fixed fee that does not bill per token | Cost 0 against zero unit prices, price source `included`; never priced from the catalog                      | `included`              |
| **Free**                | The endpoint charges nothing                                                        | Cost 0 against a labelled zero, price source `provider`                                                      | `$0 free`               |

- **A flat-rate custom plan reads `included`, a free one reads `$0 free`.** They are different
  statements, so `GET /api/models?isFree=true` matches the free provider's models and not the
  flat-rate one's.
- **A model's own price still wins.** A model with a price you saved or its **Free** tick keeps it
  under every setting, records price source `model`, and says so on its row. The Free tick and
  **Save price** stay for per-model exceptions.
- **Choose Flat-rate plan only if your plan does not bill per token.** A metered endpoint marked
  flat-rate records 0 and understates your spend. The setting defaults to Per token, so nothing
  changes for an existing provider until you choose.
- **It applies from the moment you save it.** The mode is read when a request is dispatched, and
  a row already recorded keeps its price snapshot and cost. Setting a provider back to Per token
  restores each model's price state as if the mode had never been set, because no model row is
  rewritten by a change of mode.
- **Synchronous requests only.** Batch jobs (`/v1/batches` and a bridged tier) are priced as
  before: they never read the billing setting and never record `included` or `provider`.
- **Custom endpoints only.** The API refuses a billing mode other than `per_token` on any other
  kind (`422`), and changing a provider's kind away from Custom resets it to Per token in the
  same save.

### Model lists stay current

polyrouter **re-lists every provider's models about once a day** in the background — API-key,
custom, local, and subscription providers alike (anything with a credential, or a local server;
a provider waiting to be reconnected is skipped; local servers only on a self-hosted instance).
It only calls the provider's model listing — never a chat or a Test — spreads the work
round-robin over hourly ticks, backs off from an endpoint that keeps failing (1h, 2h, 4h … up to
a day), and a listing's success or failure never changes the provider's status. (Getting a
listing still renews an expiring sign-in as any request would, so a sign-in the provider has
revoked is still recorded as "reconnect".) New models appear on their own. A model the provider **stops listing** is
marked **"no longer offered"** — on the Providers page, in the model picker, and on every tier
entry or rule that routes to it — rather than silently kept or deleted. Routing still sends to it
(a rejection falls through your chain as usual); once you've moved your routing off it,
**Remove** deletes it, after telling you which tier entries and rules it affects. **Sync models**
still refreshes a provider on demand.

### Users & registration

The **first account to sign up owns the instance**: it becomes the admin and
registration immediately closes to **invite-only** (racing sign-ups during that
first moment are refused — exactly one bootstrap winner). Everything after that
is managed from the admin-only **Users** page (account menu, bottom of the
sidebar):

- **Invites** — single-use links pinned to an email, expiring after 72 h. With
  server SMTP configured (`SMTP_HOST` + `SMTP_FROM`) the invite is emailed
  automatically; without it, copy the link from the dashboard and deliver it
  yourself — issuing never depends on SMTP. Only a token hash is stored (plus a short lookup
  prefix — never the full token), and the raw token travels in the link's `#fragment`, which browsers never send to
  servers or proxies.
- **Roles** — promote/demote admins. The last _enabled_ admin can never be
  deleted, demoted, or disabled (the API refuses with `409`).
- **Disable** — cuts both credential planes at once: dashboard sessions are
  revoked immediately and every agent API key the user owns stops working on
  `/v1`. Re-enabling requires a fresh sign-in.
- **Registration mode** — reopen public sign-up (`open`) or keep it
  `invite_only`, live from the dashboard.

**Upgrading an existing instance closes public sign-up** (the migration seeds
`invite_only`); reopen it under Users → Registration if you want walk-in
sign-ups back. Break-glass if you ever lock yourself out (no enabled admin
left): fix the row directly in Postgres, then sign in again —

```sql
UPDATE "user" SET disabled = false, role = 'admin' WHERE email = 'you@example.com';
```
