---
"@omega/studio": patch
---

Fixed: `omega serve`, `omega dev` and Omega Studio no longer keep finished runs in memory. The server held the last 64 runs, and every run that was started in the last minute, with all their steps, checkpoints and events, so a server with large runs or many of them needed much more memory than its work did. A finished run is now read from the store alone. What a subagent reports after its run ended is kept as before, up to 16 million characters in all.

Upgrade: nothing to do.
