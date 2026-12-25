---
"@omega/core": patch
---

Fixed: learning artifact reviews queued in the same millisecond now list in the order they were queued. They were ordered by their random ids, so `omega learning queue-reviews` could store and list a plan's reviews in a different order from run to run.
