---
"@omega/memory": patch
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a memory cannot be saved because another program holds its lock and does not give it back, `omega memory` now names the lock file, since when it is held and by which process, and says when it is safe to delete that file. `omega chat` says the same instead of "the project is busy", and the run's `memory.write.failed` trace event has it in a new field, `heldLease`. In code it is `error.details.heldLease`. The error's message is unchanged, so a model or a remote caller does not read the path. When a lock is given back or taken over has not changed.
