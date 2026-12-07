# Live verification — MiniMax M Plan key preset (add-key-subscription-presets)

The MiniMax M Plan preset's regions are **not all verified**
(`packages/control-plane/src/subscription-presets/key-presets.ts`, `MINIMAX_M_PLAN_PRESET`):
the international host is [V], the China host and the `sk-cp-` key prefix are [U]. This check
is **optional QA** (redesign-subscription-picker): every region ships **enabled**, so a run is
not a precondition to ship. Run it with your own key to settle the [U] values below, or when a
user reports a failure. Re-run on suspicion of upstream drift.

Needs: **your own MiniMax Coding Plan key**, a running polyrouter dev stack on **Node 24**
(`export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"`,
`docker compose -f docker-compose.dev.yml up -d`, then `npm run dev`), ~10 minutes per
region. An agent never runs this for you and never uses a credential found on disk. You need
a key per region you want to verify; a China-region key (`api.minimaxi.com`) is separate from
an international one.

**Never paste the key into logs, commits or this file.** Type it into the dashboard field
only. When a step needs an agent key for `curl`, keep it in a shell variable you set by
hand (`read -s POLY_KEY`).

## Which [U] facts this settles

- **MiniMax's general Terms of Service** (JS-rendered, unread [U]; design Open Questions).
  On your first run, **re-read the ToS at the live site** and record, in the table
  below, whether it adds a resale, proxy or automation clause that applies to a plan key used
  through a personal router. If it does, MiniMax's level and copy change in the next release.
- The China host `https://api.minimaxi.com/v1` serves the same OpenAI path ([U]).
- The `/models` listing path and shape under each host ([V per research body; re-verify]).
- The key prefix `sk-cp-` ([U]): if confirmed by eye, add it to `keyHint` (prefix
  `sk-cp-`) in the registry; if not, it stays unhinted.
- Which token-cap spelling each region honours (`maxTokensSpelling`).
- That polyrouter's honest `User-Agent: polyrouter/<version>` is accepted (MiniMax declares
  no imitation identity, so there is no imitation pass).
- That a Coding Plan key is billed to the plan, **not your pay-as-you-go balance**: check your
  MiniMax balance before and after the completions in step 5.

## 1. Confirm the region is listed

Start the dev stack and check that `GET /api/providers/key-presets/available` (or the
dashboard's Add provider → Subscription list) lists **MiniMax M Plan** with the region under
test. Every region ships enabled. If this one was withdrawn (`enabled: false` in
`key-presets.ts`), flip it to `true` in your local working copy only and restart the stack.

## 2. Connect and confirm the key prefix

1. Dashboard → Providers → Add provider → **Subscription** → the **MiniMax M Plan** card.
2. Choose the region, read the terms-risk copy, paste your key, **Connect**.
3. Confirm **by eye only** whether your key starts with `sk-cp-`. Do not copy the key
   anywhere. Record yes or no.

## 3. Test (the listing)

Press **Test**. Expected: success with a model count. Record the **listing shape** and count.
A typed parse or HTTP error means the listing path is wrong for this host: record status and
body shape (never the key) and withdraw the region (`enabled: false`).

## 4. Sync

Press **Sync models**. Record the count and a few ids.

## 5. One buffered and one streamed completion

With an agent key in `$POLY_KEY` and a synced model id:

```sh
curl -sS http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer $POLY_KEY" -H 'content-type: application/json' \
  -d '{"model":"<synced-model-id>","messages":[{"role":"user","content":"Say ok."}]}'

curl -sSN http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer $POLY_KEY" -H 'content-type: application/json' \
  -d '{"model":"<synced-model-id>","stream":true,"messages":[{"role":"user","content":"Say ok."}]}'
```

Expected: a normal completion and a normal stream ending in `[DONE]`. On both hosts the request
log row is provider kind **subscription**, price source **included** and cost **0** (the
Requests table's cost cell reads `included`): never a catalog or notional price from the
`minimax` family on `api.minimax.io`, and never a null or unknown cost on `api.minimaxi.com`,
because a subscription records a known zero whatever the host or the model. Check the MiniMax
balance did not drop. Record any non-2xx and its typed error.

## 6. Capped completion (decides `maxTokensSpelling`)

Send one request with `"max_tokens": 16` and one with `"max_completion_tokens": 16` (through a
client, or by PATCHing the row's `maxTokensSpelling` in Edit). The honoured spelling keeps
`usage.completion_tokens` at or below the cap with `finish_reason: length`. Record which
works. If only `max_tokens` works, set `maxTokensSpelling: 'max_tokens'` on the region.

## 7. Honest-UA pass

Polyrouter sends exactly one `User-Agent: polyrouter/<version>`; steps 3 to 6 were that pass.
Record **pass** or the refusal. MiniMax declares no identity, so a refusal withdraws the region (never `imitationRequired`).

## 8. Result table and outcome

For each region that fully passes **and** after the ToS re-read: keep `enabled: true`, update
drifted constants (`keyHint` prefix, `maxTokensSpelling`), record the date in the registry
comment, add a row below, and commit. On a failure: withdraw the region (ship it `enabled:
false`; rows already connected from it keep working) or fix the drifted constant, and document
the failure here.

| Region | Date | ToS re-read result | `sk-cp-` seen | Listing shape | Models | `maxTokensSpelling` | Honest UA | Result      | Notes                      |
| ------ | ---- | ------------------ | ------------- | ------------- | ------ | ------------------- | --------- | ----------- | -------------------------- |
| intl   | —    | —                  | —             | —             | —      | —                   | —         | **not run** | Ships enabled; not run yet |
| cn     | —    | —                  | —             | —             | —      | —                   | —         | **not run** | Host is [U]; ships enabled |

## 9. Error-shape evidence (classify-plan-quota-errors)

MiniMax's plan-error codes (`2056`, `2067`, `2057`, `2061`, `2068`, ...) come from
`https://platform.minimax.io/docs/api-reference/errorcode`, which gives **no HTTP status per
code and no envelope for the OpenAI-compatible path** **[U]**. The reader in
`packages/data-plane/src/providers/plan-errors.ts` (`MINIMAX_CODES`) takes the first of
`error.code` and `base_resp.status_code`. If a plan error occurs **naturally** during any step
above, record it here. Never exhaust a plan on purpose, never paste a key: this section is for
what you happened to see, nothing else.

Record, per error:

- **HTTP status.** In particular, whether a plan error arrives as **HTTP 200 with a
  `base_resp` body**. That case is a follow-up (a 2xx error is not handled by this change).
- **Envelope keys**, for example `error.code`, `error.message`, `base_resp.status_code`,
  `base_resp.status_msg`, with the message redacted except its documented template. Which
  field actually carried the code decides how the reader is narrowed.
- **`Retry-After`:** present or absent, and if present its form (delta seconds or HTTP-date).
- The numeric code, and whether it matches the documented table.

| Region | Date | HTTP status | Code and the field that carried it | Envelope keys | `Retry-After` | Notes             |
| ------ | ---- | ----------- | ---------------------------------- | ------------- | ------------- | ----------------- |
| intl   | —    | —           | —                                  | —             | —             | none recorded yet |
| cn     | —    | —           | —                                  | —             | —             | none recorded yet |

Never exhaust a plan on purpose, never paste a key. Share only what the table asks for.
