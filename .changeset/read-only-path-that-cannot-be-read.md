---
"@omega/core": patch
---

Fixed: when a command leaves a folder in a read-only path (`antiLeak.readOnlyPaths`) that Omega may not read, the path is put back as after any other change. Before, this and every later command ended with "permission denied". When the disk itself does not answer, as a network drive that is gone for a moment, every file stays where it is, and one read that fails is not taken for a change.

Upgrade: nothing to do. If a sandbox of yours ends every command with "permission denied", look for a folder that nobody may read in its read-only paths, and take it away once.
