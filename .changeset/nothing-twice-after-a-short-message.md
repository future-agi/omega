---
"@omega/core": patch
---

Fixed: after a short message such as "Go on.", an agent is not given messages out of memory that stand in the conversation already. The search for the memory of the task found the earlier message itself, too, and the model read it twice.
