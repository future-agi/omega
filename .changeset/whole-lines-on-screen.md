---
"@omega/cli": patch
---

Fixed: `omega permissions` shows the ids of runs, sessions and calls whole, and the reason you give with `--reason`. The last characters of a line were replaced by `[redacted]` when a saved key happened to begin with them.
