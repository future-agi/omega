# Restack resolutions (row 7 onto sealing round 4): security files

Each line: row 7 patch number and source commit, path, what the resolution kept.

- 014 fdd1875b packages/memory/src/stores/memory.ts: InMemoryMemoryStore ctor = BASE body (recallCandidateLimit, declareMemoryStoreWriteGate, tenancy) + row7 type `MemoryStoreEmbeddingOptions & MemoryReadLogOptions & MemoryTombstoneRetentionOptions`; FileMemoryStore ctor = BASE body + type `FileMemoryStoreOptions & MemoryReadLogOptions & MemoryTombstoneRetentionOptions`; EOF = BASE sealing block (encryption, erased list, rollback ledger) then row7 installMemoryTombstones block
- 047 f5f15624 packages/memory/src/stores/memory.ts: both ctors keep BASE body (recallCandidateLimit, write gate, tenancy) and BASE FileMemoryStoreOptions type, plus row7 validateMemoryTombstoneRetention(options) call
- 094 f0e4e7e7 packages/core/src/sqlite.ts: import list union (BASE resolveMemoryStoreWriteGate + row7 stripTombstoneAuditMarks)
- 101 77e7667c packages/memory/src/stores/memory.ts (10 hunks): kept BASE erased-id list (field, copy, read, write, swap, state) AND row7 tombstoneAuditIds set beside it; importPortableState keeps BASE screening of the prepared copy (stored), refuseErasedIds and carried-id handling, wrapped in row7 rekeyTombstoneAuditEntryIds over stored (not raw state)
- 103 6c30ecbc packages/core/src/sqlite.ts: import list union (BASE resolveMemoryStoreWriteGate + row7 tombstone-audit helpers)

No resolution deleted a check from either line.
