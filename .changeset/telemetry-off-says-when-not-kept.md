---
"@omega/cli": patch
---

Fixed: `omega telemetry off` and `omega telemetry on` now say so when the setting could not be changed. If that happens inside a chat, type the command in a terminal.

Upgrade: a script that runs `omega telemetry off` or `on` where the setting cannot be saved now gets exit code 1.
