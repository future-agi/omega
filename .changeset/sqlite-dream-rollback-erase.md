---
"@omega/core": patch
"@omega/memory": patch
---
Fixed: a memory that somebody erases while a dream is rolled back stays erased, in a `SqliteMemoryStore` too, and the rollback names it.

Upgrade: nothing to change.
