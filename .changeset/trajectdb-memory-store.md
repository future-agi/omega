---
"@omega/core": minor
"@omega/memory": minor
---

Added: `TrajectDbMemoryStore` keeps agent memory in TrajectDB files on one machine: records and their vectors in one encrypted folder, with nothing to install and no server. Open it with `await TrajectDbMemoryStore.open("./support.tedge")`. It has all four recall legs and ranks as the in-memory store does, and several programs on the machine can use one folder at the same time. When `delete` returns, no file of the folder has the record's text or vector any more. `deleteMany` removes several records in one step. A memory takes up to 128 MB; a warning comes at 80%, and when something was not saved. It has been run on Linux x64 so far. The memory package carries the engine of TrajectDB 1.12.0 for it, as one compressed file of 0.24 MB; its license is in the package's `THIRD-PARTY-NOTICES`.

Upgrade: nothing to change. Every other store stays as it is, `SqliteVectorMemoryStore` too.
