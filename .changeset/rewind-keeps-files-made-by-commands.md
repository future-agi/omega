---
"@omega/cli": patch
---

Changed: `/rewind --files` and `/rewind --both` never delete a file that was already on disk, but not in the checkpoint, when a file tool of Omega first used it, for example one that a shell command moved, copied or made and Omega then edited. They list it under "Not removed" (`keptNotInCheckpoint` with `--json`), also with `--include-unscoped`. A file that Omega's file tool made new is still removed.
