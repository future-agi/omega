---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: when `omega serve` starts and an earlier server was killed in the middle of runs, it now prints how many runs were cut off, their ids and how to continue them. They do not go on by themselves.
