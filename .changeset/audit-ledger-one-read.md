---
"@omega/core": minor
---

Changed: `FileOmegaAuditLogStore` reads and parses its ledger file once and then keeps it in memory, so recording a decision no longer takes longer to read and parse with every decision ever made. The file, its format and its signed anchor are the same as before. Before each record the store compares the file with the text it wrote last, byte for byte, and reads it again in full when they differ, so a change made between two records stays in the file, as before. `verifyChain()` still reads the disk. `get()` and `list()` now return copies, and the store sets the modification time of the file 20 milliseconds back.

Upgrade: nothing to do; ledgers written before keep working, and version 1.9.0 of `@omega/core` can read the new ones. The store holds the entries and the text of the file in memory, together two to three times the size of the file. An entry you got from `get()` or `list()` is yours to change; another `list()` no longer shows that change.
