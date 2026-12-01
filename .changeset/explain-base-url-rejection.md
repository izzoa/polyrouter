---
'@polyrouter/frontend': patch
'@polyrouter/shared': patch
'@polyrouter/control-plane': patch
---

A refused provider base URL now says why, on self-hosted installs

Adding, editing, testing or syncing a provider, and connecting a key preset, used to answer every refused address with `base_url failed SSRF validation`. Under `MODE=selfhosted` the message now continues with the reason: the host could not be looked up (with the resolver's code, such as `EAI_AGAIN` or `ENOTFOUND`), the host resolves to a non-public address (with that address), or plain `http` was used where only a local loopback provider may use it. Any signed-in dashboard user on the instance can see the address or code. Under `MODE=cloud` the message is unchanged. Which URLs are accepted does not change.
