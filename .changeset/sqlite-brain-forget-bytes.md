---
"@omega/core": minor
---

Changed: `SqliteBrainMemoryBackend.forget` and `decay` overwrite the bytes of a removed memory in the database file and empty the write-ahead log, also behind `POST /memory/forget` and `/memory/decay` of `createMemoryBackendHttpHandler`. The answers are as before.

- `physicalErasureResidual()` is new: `true` while another connection keeps the log from being emptied. The next `forget` or `decay` tries again.

Upgrade: a memory that an earlier version forgot can still have its bytes in unused pages of the file. Run `VACUUM` once on the database, with no other connection open, to remove them.
