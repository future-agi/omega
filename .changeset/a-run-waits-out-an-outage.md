---
"@omega/cli": patch
---

Changed: With `--retry-window <seconds>` a run whose provider goes away in the middle of its work is parked at its last finished step and goes on by itself, with its tools, once the provider is back.
