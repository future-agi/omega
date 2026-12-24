---
"@omega/memory": patch
---

Fixed: many records of a memory file are erased in one write. `verifiablyDeleteMemories` and `verifiablyEraseMultimodalMemory` rewrote the whole `FileMemoryStore` file twice for every record, so an erase of hundreds of records took minutes; it now takes seconds. When the write fails or the process ends in the middle, all of these records are still there or all are gone (one write for every 2,000 records). Each record still has its own receipt with the same fields, checked against the file on disk after the write.
All records are gone when the first receipt is checked, so some receipts say something else than after an erase one by one. A record whose text another record of the same erase held too reads `verified: true`, also in a file that is not encrypted and in `verifiablyEraseMultimodalMemory`. A fact that was drawn from another record of the erase reads `found: true`. When the file has a second name (a hard link), which still holds all of the records, every receipt reads `verified: false`, not only the first.
A file store with something of yours in front of its `delete`, `deleteLink` or `redactMemoryOperations` (a wrapper, a subclass, a `Proxy` around the function, a spy in a test) erases one by one: it is called for every record, and what it refuses stays. Other stores and tenant views erase one by one as before.
