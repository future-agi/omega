---
"@omega/memory": patch
"@omega/core": patch
---

Fixed: the memory of an agent that works in many steps no longer grows with the square of its steps. After each tool step a short note is saved, and each note listed the notes of all other steps as contradictions: 19.7 MB after 750 steps, now 0.6 MB. Notes about different steps are no longer compared with each other, so they are stored with the verdict `clean`. A step note is a memory whose data holds `taskId` and `stepIndex` and whose text names that step, such as `tool grep (step 5): passed`. Every other contradiction is still found. A stored record now holds at most 20 contradictions, the newest ones, and `contradictionCount` gives the true number when there are more; the answer of the write gate still holds all of them.

Upgrade: nothing to change. An event log from an earlier version opens as before, and its old entries keep their size, because the log is never rewritten. A record in a memory store gets the short list when it is stored again.
