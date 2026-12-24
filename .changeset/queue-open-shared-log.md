---
"@omega/core": patch
---

Fixed: with `createWorkQueueSqliteEventStore`, several processes that opened a new database file together could fail at once with "database is locked". The open now waits for the others, usually for no longer than `timeoutMs` (5 seconds by default) and at most for about twice that. If the file is still held then, it throws a `WorkQueueError` with the code `lock_timeout`.

Upgrade: nothing needs changing. Existing SQLite files open as they are.
