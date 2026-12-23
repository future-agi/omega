---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: saving a memory works on Windows without administrator rights. Before, every write to a memory file, for example by `omega memory put` or `/remember` in a chat, stopped with `EPERM: operation not permitted, symlink`, because Windows lets only administrators create the link that Omega used as a lock. On Windows the lock is now an ordinary file. Nothing changes on other systems.
