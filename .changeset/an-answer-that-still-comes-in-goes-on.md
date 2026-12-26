---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an answer that was still being written was cut off after 5 minutes in the full-screen chat, and after 10 minutes in `omega chat -p`, in the line chat and by helpers. As long as words or pieces of a tool call come, no limit of time ends an answer now, unless you set one with `OMEGA_MODEL_TOTAL_TIMEOUT_MS`.

Fixed: a provider that keeps a request in its queue and sends only signs of life, as some do at a busy hour, gets 10 minutes in the full-screen chat too, where it was 5. The busy line names the provider and how long no word has come from it. When the time is over, the request is not sent again: in `omega chat -p` and the line chat that made 40 minutes without a word. The message says what happened and how to go on. In an app on `@omega/core` too, a call whose `totalTimeoutMs` ends it before the provider sent a word is not sent again by the built-in retries.

Upgrade: nothing to do.
