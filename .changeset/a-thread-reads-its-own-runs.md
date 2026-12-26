---
"@omega/studio": patch
---

Fixed: `omega serve` and `omega dev` need less memory and time on a store with many runs. Opening or making a thread now reads that thread's own runs, not every stored run of the project.
