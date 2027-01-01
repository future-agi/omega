---
"@omega/core": minor
---

Added: `deleteMany(ids)` of `InMemoryDurableRunStore` and `FileDurableRunStore` deletes many durable runs at once and returns the ids that were there. The file store writes its file once for all of them.

Changed: `FileDurableRunStore` writes the changes that wait for its file together. Twenty new runs that are submitted at the same time are one write instead of twenty. Each call is still answered only when its change is in the file, and the file has the same format as before.

Upgrade: nothing to do. `deleteMany` does not look at the status of a run: cancel a running one first.
