---
"@omega/cli": patch
---

Fixed: `omega doctor --online` asks every model server that you added, also one from providers.json, and exits 1 when one is down or refuses its key.
