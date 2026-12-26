---
"@omega/studio": patch
---

Fixed: in `omega serve` and `omega dev`, the run list, a run's totals and calls, a cancel and a delete read every stored checkpoint of a run first. They now read only the run's own row, so a long run no longer slows them down. A run whose checkpoints are too large to read stays in the list and can be deleted, and every other run works as before.
