---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a model call stalls twice and a request before or between the two was refused or lost its connection, the error now says, for example, "3 attempts, 2 of them stalled". It said "2 attempts, each stalled", which was neither the number of requests nor true of each. `omega run` and a chat through the gateway print this line.

Upgrade: nothing to change. `attempts` on `ModelStreamStalledError` counts every request of such a call, so it can now be more than 2.
