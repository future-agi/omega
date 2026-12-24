---
"@omega/core": patch
---

Fixed: a society with a large roster forms faster. `runSociety` compared roles and members again and again before the first member started, both when it was given many roles and when a worker model helped to choose the members, so the wait grew much faster than the roster. The same members get the same roles as before.
