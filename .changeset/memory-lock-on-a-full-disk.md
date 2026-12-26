---
"@omega/memory": patch
---

Fixed: a memory write on a full disk fails at once. It left an empty lock file behind, so each later write waited 10 seconds for a lock that belonged to nobody.
