---
"@omega/core": patch
---

Fixed: on Windows, two processes that use the same file store, for example two `omega` runs that write one trace file, no longer block each other for good. A process that had finished could not give its lock back while the other one was looking at it: the write was reported as failed with `EPERM: operation not permitted, rename`, and the lock stayed behind, so every later write waited 15 seconds and then failed with `Timed out acquiring ... lock`. Giving a lock back, clearing the lock of a process that is gone, and replacing a trace file are now tried again for up to 2 seconds.

Upgrade: nothing to do. No option, file format or error changes. On Windows, such an operation can take up to 2 seconds longer before it fails with the same error as before.
