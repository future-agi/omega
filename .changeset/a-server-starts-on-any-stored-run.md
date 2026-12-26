---
"@omega/studio": patch
---

Fixed: `omega serve` and `omega dev` start again on a store that holds a run with a very deeply nested value, for example in its input. The clean-up of old runs at each start ended with "malformed JSON" on such a run. It now reads that run itself, and never deletes one that it cannot read.
