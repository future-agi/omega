---
"@omega/core": patch
---

Fixed: a container sandbox whose workspace folder itself is read-only, as after `chmod 555 .`, can be deleted and can sleep. Before, the call failed with `cleanup_failed`, and a sandbox that was put to sleep could not be resumed. A local sandbox had the same fault with a read-only folder whose name is not valid UTF-8, or that is in such a folder; it can be deleted and can sleep too.

Upgrade: nothing to do.
