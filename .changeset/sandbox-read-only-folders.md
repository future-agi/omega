---
"@omega/core": patch
---

Fixed: a container sandbox that holds a read-only folder, such as the module cache of Go, can be deleted and can sleep. Before, its workspace could not be removed: the call failed with `cleanup_failed`, and a sandbox that was put to sleep could not be resumed.

Upgrade: nothing to do.
