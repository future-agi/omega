---
"@omega/memory": minor
---

Added: `DreamRollbackResult.skippedRecordIds`, `DreamUndoSnapshot.updatedRecordAfterSha256`, and `DreamUndoSnapshot.postDreamStateSha256` to support selective, lock-safe dream rollback that preserves concurrent post-dream writes and post-dream erasures, alongside encrypted compact dream receipts, bounded memory store queries, and single-flight gateway/Vertex caching.

Upgrade: No breaking changes. Existing dream receipt files remain readable via a backward-compatible reader; new receipts are stored as compact sealed headers with bounded encrypted delta undo files.
