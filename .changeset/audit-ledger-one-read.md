---
"@omega/core": minor
---

Changed: `FileOmegaAuditLogStore` reads its ledger file once and then keeps it in memory, so recording a decision no longer takes longer to read and parse with every decision ever made. The file, its format and its signed anchor are the same as before. The store checks the file before each record and reads it again in full when anything else changed it, and `verifyChain()` still reads the disk. `get()` and `list()` now return copies, and the store sets the modification time of the file 20 milliseconds back, so that a later change always shows.

Upgrade: nothing to do; ledgers written before keep working, and version 1.9.0 of `@omega/core` can read the new ones. The store holds the entries and the text of the file in memory, together two to three times the size of the file. An entry you got from `get()` or `list()` is yours to change; another `list()` no longer shows that change.
