---
"@omega/studio": patch
---

Fixed: the lists of runs and threads in `omega serve`, `omega dev` and Omega Studio take less time and memory on a store with many or long runs. A list now reads what it shows of each run, once after a start and again when that run changes. This holds for the SQLite store and for Postgres.
