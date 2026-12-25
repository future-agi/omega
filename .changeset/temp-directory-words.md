---
"@omega/core": patch
---

Fixed: the report of a local sandbox and its page say what becomes of a file that a command writes to `/tmp` itself. On Linux with a mount namespace the command has an empty `/tmp` of its own, and the file is gone when it ends. Use `$TMPDIR` for files that the next command needs.
