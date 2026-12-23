---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: on Windows, saving a memory no longer fails with `EPERM` or `EBUSY` because another program has the memory file or its lock open for a moment, for example a second `omega` that loads it, a virus scanner or a backup. The write now tries again for up to 2 seconds. Before each new try it checks that it still holds the lock and was not stopped. Before, `omega memory put` could stop with exit code 1 and leave its lock file behind, so the next write waited 10 seconds. A file that stays locked is still reported with the same error.
