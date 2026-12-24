---
"@omega/memory": patch
"@omega/core": patch
"@omega/cli": patch
---
Fixed: each write of a chat's memory file takes longer as the memory grows, and a turn wrote it several times. The question and the answer of a turn now go to disk together. In `omega chat --no-tui`, the two records about how the turn went do so too, so such a turn writes the file three times instead of five.
Records that are put in a `FileMemoryStore` at the same time share one write of the file. `put` still returns only when its own record is on disk, the records keep the order of the calls, and when a shared write fails each record is written by itself, so every caller is told what happened to its own record. A `put` with `dedupe`, `signal` or `lockTimeoutMs` is written by itself, as before.
Each record that is put in a `FileMemoryStore` has a later `createdAt` than the one put before it, also in the same millisecond and after the clock was set back by up to a day. So of two memories that contradict each other, the newer one counts.
A run of `OmegaRuntime` that keeps both sides of a turn in such a store now writes the question together with the answer. When no answer is kept, or it could not be shown, the question is still stored.
