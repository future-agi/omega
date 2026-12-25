---
"@omega/studio": patch
---

Fixed: in `omega serve` and `omega dev`, a workflow run was stored again as a whole at every step, so each step took longer than the one before it. A step now stores only what is new: a run of 300 small steps takes seconds instead of minutes.

Upgrade: nothing to do. An earlier version can still open the store. It shows an unfinished long run with its first and its newest checkpoint and can continue it; the others are back once you upgrade again. When the earlier version removes old checkpoints of a long run, their space on disk is free only after the run is written again or deleted.
