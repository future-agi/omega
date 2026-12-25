---
"@omega/memory": minor
"@omega/core": patch
"@omega/cli": patch
---

Fixed: restoring a memory snapshot no longer makes the store about twice as large each time. Every restore wrote the whole snapshot into its `snapshot.restore` log entry, with all earlier log entries in it, so a store of 300 records went from 0.4 MB to 46 MB in five restores. The entry now names what was restored: the snapshot's id and fingerprint, and the id, scope and tenant ids of each record. This holds for the in-memory, file and SQLite stores. `restoreSnapshot`, and `memoryRestoreBundle` for a store of your own, also say what is wrong when they are given something without blocks, links or operations. `memoryRestoredSnapshotToJson` in `@omega/memory` builds the entry, for a store of your own.

Upgrade: nothing to change for stores and exported bundles. Entries that an earlier version wrote stay as they are and are still read, exported, restored and erased, and an earlier version still opens a store written by this one. A program that passed the `after` of a `snapshot.restore` entry to `restoreSnapshot` can no longer do so, since the entry does not hold the snapshot any more: call `exportSnapshot()` before a restore and keep that bundle to undo it.
