---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: `omega serve` and `omega dev` no longer skip a schedule in silence. When a cron's time passed more than a minute before the server could start its run, for example because the server was down, they print one line with the cron, the times it missed, its next run and the request that runs it now.
