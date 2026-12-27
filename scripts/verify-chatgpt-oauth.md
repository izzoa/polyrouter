# Live verification — ChatGPT Plus/Pro OAuth preset (add-chatgpt-responses)

The ChatGPT preset's constants are **ecosystem-known (Codex CLI's public OAuth client),
not documented contracts** (`packages/control-plane/src/subscription-oauth/presets.ts`),
and the `openai_responses` wire shapes are golden-pinned from the same ecosystem knowledge
(`packages/data-plane/src/proxy/translate/responses.ts`). Per the spec, the preset ships
**`enabled: false`** until this check passes against a real ChatGPT Plus/Pro account — an
enabled-and-known-broken preset must never ship. Re-run on suspicion of upstream drift.

Needs: a ChatGPT Plus or Pro account, a running polyrouter dev stack (`npm run dev` +
`docker compose -f docker-compose.dev.yml up -d`), ~10 minutes.

polyrouter sends `Authorization: Bearer` + `chatgpt-account-id` +
`OpenAI-Beta: responses=experimental`. **If acceptance turns out to require another header,
record any header the endpoint requires and pin it in the preset.**

## 1. Temporarily enable the preset

In `presets.ts`, flip `CHATGPT_PRESET.enabled` to `true` (local working copy only) and
restart.

## 2. Connect end-to-end

1. Dashboard → Providers → Add provider → **Subscription** → the **ChatGPT Plus / Pro** card.
2. Open the sign-in link; approve. Expected: an auth.openai.com authorize page for the
   Codex client; after approval the browser lands on a **dead `localhost:1455` tab**
   (unreachable-page error) whose address bar carries `?code=…&state=…`.
3. Paste that full URL back; the card should show **Connected · auto-refreshes**.

Record and pin back into the code/goldens if they differ:

- the authorize/token URLs actually used (`authorizeUrl`, `tokenEndpoint`);
- whether the token exchange demanded `application/x-www-form-urlencoded`
  (`tokenRequestEncoding: 'form'`) and whether the id_token claim path is
  `payload["https://api.openai.com/auth"].chatgpt_account_id` (account-claim extraction);
- `expires_in` (from `credential_expires_at` in the DB vs the connect time).

## 3. One proxied completion (the wire goldens' live check)

Sync models (lists the backend's **own catalog** — `GET /backend-api/codex/models?client_version=…`;
since add-live-subscription-models no model id is bundled), route a tier at a ChatGPT model on this
provider, and send one `/v1/chat/completions` request with an agent key. Expected: a
normal completion, and a streamed request delivers deltas.

Verify/record against the pinned constants:

- the chat path (`/backend-api/codex/responses`) and the beta header value
  (`responses=experimental`) are accepted;
- the **catalog listing** answers `200 {"models":[…]}` with ONLY the three identity headers,
  and Test (which IS that listing — it names no model) reports ok; if the newest model
  family is missing, bump `CHATGPT_CATALOG_CLIENT_VERSION` in
  `packages/data-plane/src/providers/responses-adapter.ts` to the current Codex CLI
  release (a stale value only withholds models newer than it — it never fails the listing);
- `max_output_tokens`, `store: false`, and the `input`/`instructions` request fields are
  accepted as pinned in `translate/responses.ts` (a 4xx naming a field means the golden
  files need the verified name);
- tool calling round-trips (`function_call`/`function_call_output` with `call_id`).

If the backend rejects OAuth-authenticated requests because a header is missing, record
any header the endpoint requires and pin it in the preset.

## 4. One forced refresh

The resolver reads expiry from the **encrypted envelope** — editing the display column
alone forces nothing. Rewind the authoritative envelope with the (preset-agnostic) helper:

```sh
DATABASE_URL=… PROVIDER_CREDENTIAL_KEY=… \
  node scripts/force-oauth-refresh.mjs <provider-id>
```

then send another request (or Test). Expected: it succeeds and `credential_expires_at`
jumps forward. **Record whether auth.openai.com rotates the refresh token or omits it** —
both are supported (an omitted `refresh_token` retains the stored one), but the observed
behavior belongs in this file. Verify the account id survived the refresh (reconnect is
NOT needed; the row keeps working). Also verify the revoked path once: revoke the Codex
app's access from the ChatGPT account settings, run the helper again, send a request →
the card shows **reauthorize required** (no repeated IdP calls in the logs); reconnect
restores it.

## 5. Ship it

All checks pass → flip `CHATGPT_PRESET.enabled` to `true` for real, update this file's
"verified on" line, and commit both together.

Verified on: **2026-07-18**, against a real ChatGPT account (dev stack, Node 24).
All steps passed: connect + nested account-id claim, buffered + streamed proxied
completions (`/v1/chat/completions`, plain and `stream:true`), live tool calling
(`function_call` lifecycle), bundled sync, and a real forced refresh with the account
id retained. **Only the three documented headers were needed** — no `originator`, no
session fingerprints, no imitation instructions.

### Findings pinned back into the code during this run

- **Token exchange:** `auth.openai.com` rejects a `state` param in the token body
  (`400 unknown_parameter`) → `includeStateInExchange: false` (Claude's endpoint
  wants it — per-preset field). Errors come as a NESTED object
  (`{"error":{"code":"token_expired",…}}`) → `classifyTokenFailure` recognizes it
  (`token_expired`/nested `invalid_grant` = dead grant). The token client pins
  `Accept-Encoding: identity` (a zstd-compressed IdP response crashed Node < 23.8's
  undici — and the dev stack must run the engines-pinned Node 24).
- **The Responses wire is STREAMING-ONLY** ("Stream must be set to true") — buffered
  `chat()` is stream-and-collect. It **rejects** `max_output_tokens`, `temperature`,
  and `top_p` ("Unsupported parameter") — all three are documented drops; token caps
  cannot be enforced upstream on this backend.
- **Model allowlist (live):** `gpt-5.4-mini`, `gpt-5.6-sol`, `gpt-5.6-terra`,
  `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.4` (plus a purpose-built `codex-auto-review`,
  deliberately not bundled). The ecosystem-guessed `gpt-5`/`gpt-5-codex` ids were
  rejected. A models endpoint EXISTS (`GET /backend-api/codex/models?client_version=…`)
  but requires a client-version identifier — left unused (bundled sourcing) per the
  no-fingerprint stance; revisit if the bundled list drifts.

### Re-verified 2026-09-24 (add-live-subscription-models)

The bundled list DID drift: OpenAI retired `gpt-5.4-mini` (the bundled probe model) and
`gpt-5.4` around 2026-09-22 and added GPT-6 Astra/Sol/Luna, so every Test of a healthy
sign-in failed with a 400. Read-only probes of the catalog with a real ChatGPT account:

| Request                                               | Result                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------- |
| the three identity headers + `client_version=0.156.1` | `200 {"models":[…]}`, 9 entries, `ETag`                               |
| same, no `client_version`                             | `400` — `client_version` "Field required"                             |
| same, `client_version=0.0.0`                          | `200`, 7 entries — models needing a newer client withheld             |
| no `OpenAI-Beta` header                               | `200` — the header is not needed here (sent anyway: one identity set) |

No `originator`, user agent, or session header was needed — `client_version` is a
compatibility parameter, not identity. polyrouter now lists this catalog (only
`visibility: list` entries), Test is that listing, and a daily refresh flags models the
catalog stops offering (`unlisted_since`) instead of any preset naming a model.

- Event names, `store:false`, `instructions`, tools/`tool_choice`/`parallel_tool_calls`,
  and the usage shape (incl. `input_tokens_details.cached_tokens`) all matched the
  golden files; extra `response.in_progress`/`response.content_part.*` events fall
  into the documented skip rule.

### Re-verified 2026-12-15 (track-client-versions)

The owner approved both probes against the maintainer's account. Each sent the three
documented headers and `User-Agent: polyrouter/0.34.0`.

| Request                                                          | Result                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1: GET catalog with `client_version=0.177.4`                    | HTTP 200, 934,907 bytes, ETag `W/"921e07e7c067e2b53760218ec711897e"`. Of 13 entries, 9 were `list` and 4 were `hide`. All five missing slugs were `list`: `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-sol`, and `gpt-6.1-terra`. |
| P2: stream one `gpt-6.2-sol` response without a `Version` header | HTTP 200, text `ok`, and `response.completed`. Usage was 19 input and 5 output tokens, with 0 reasoning tokens.                                                                                                                                |

P2 settled Branch A of design Decision 7. The second chat probe would have used additional
plan quota, so the recorded live inference result covers one model on one account.

### Re-verified 2026-12-21 (add-reasoning-effort-mapping: `reasoning.effort`)

The owner approved R0-R5 against one account. Each call sent the three documented headers. The
POSTs went to `/backend-api/codex/responses` with `store: false`, `stream: true`, a one-line
`instructions` and one user message. One account, these models, this day.

| Probe                                            | Result                                                                                                                                                                                  |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R0: catalog, `client_version=0.177.4`            | HTTP 200, 13 entries. The 9 `list` entries state `supported_reasoning_levels` and `default_reasoning_level`; some list `ultra` or `persistent`.                                         |
| R1: `gpt-6.2-sol`, `effort: low`                 | HTTP 200, `response.completed`, the response echoes `effort: low`.                                                                                                                      |
| R2: `medium`, `high`, `xhigh`, `max`             | HTTP 200 each, value echoed.                                                                                                                                                            |
| R2: `none`, `minimal`                            | HTTP 400 `unsupported_value`: not supported with `gpt-6.2-sol`; its values are `low`, `medium`, `high`, `xhigh`, `max`.                                                                 |
| R2: `ultra`, `persistent`                        | HTTP 400 `invalid_value`: the API's values are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, although the catalog lists both. Sent to `gpt-6.2-sol` only.                 |
| R3: `bogus`                                      | HTTP 400, `type: invalid_request_error`, `code: invalid_value`, `param: reasoning.effort`.                                                                                              |
| R4: `low` on the other 8 `list` models           | HTTP 200 on all: `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-luna`.                                            |
| R5: one puzzle on `gpt-6.2-sol`, twice per level | `low`: 43 and 47 reasoning tokens (197, 201 output; 5.5 s, 5.2 s). `high`: 74 and 53 (228, 215 output; 6.5 s, 6.1 s). The control has a measurable but small effect on this small task. |

**Branch C** (design Appendix C): accepted only for some values. By the owner's decision,
polyrouter sends the closest value the model accepts: `none` and `minimal` become its lowest
level (`low` when its levels are unknown), `ultra` and `persistent` its highest, and a value with
no closest match is dropped.

## Reasoning effort after v0.35.0 (2026-12-26)

Two requests with the same prompt to `gpt-6.2-sol` on the ChatGPT provider, through a deployed
v0.35.0. Read from the Requests page.

| `reasoning_effort` | Tokens in | Tokens out | Status |
| ------------------ | --------- | ---------- | ------ |
| `low`              | 36        | 6          | OK     |
| `high`             | 36        | 35         | OK     |

Pass: the higher effort produced more output tokens.
