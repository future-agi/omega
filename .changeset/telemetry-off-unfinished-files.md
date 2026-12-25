---
"@omega/cli": patch
---

Fixed: `omega telemetry off` now also deletes unfinished files of the offline queue, which a command left when it was killed while writing one. A write that fails, for example because the disk is full, no longer leaves such a file behind.
