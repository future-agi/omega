---
"@omega/studio": patch
---

Fixed: when another program holds Studio's database file for some seconds while a run works, such as a database program with a change it has not saved, that run no longer stays "Running" until `omega dev` is started again. It shows as Interrupted as soon as the file is free, and Continue finishes it. A request that cannot be saved meanwhile says that another program is using the file and what to do, not only "database is locked".
