---
"@omega/cli": patch
"@omega/core": patch
---

Changed: when a provider refuses a request and names a time to wait, `omega chat` says that time. The fix of a failed message reads "The provider asks to wait 1 hour. Wait that long, …" instead of "Wait a minute, …", in `--json` too, and the line about the next try says how long it waits. What a script reads on stdout is the same as before; the time is on stderr. A time is told only when the provider named it itself (`Retry-After`).

Upgrade: nothing to change. For `@omega/core` no type, wait or retry differs.
