---
'@polyrouter/control-plane': patch
'@polyrouter/data-plane': patch
'@polyrouter/frontend': patch
---

Reject a trailing comma after the last member of a streamed batch JSON object as malformed, matching the existing rejection inside the streamed array.
