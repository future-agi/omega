---
"@omega/core": patch
---

Fixed: a sandbox with a file or folder whose name holds a line break or a tab can sleep, and wakes up with it. Before, such a file made the sleep fail with `snapshot_corrupt`, and the files of such a folder were lost without a word.

Upgrade: nothing to do. An older Omega refuses a snapshot with such a name, with `snapshot_corrupt`, before it makes anything.
