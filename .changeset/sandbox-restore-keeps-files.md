---
"@omega/core": patch
---

Fixed: when a read-only path (`antiLeak.readOnlyPaths`) that changed while a command ran is put back, and something in it cannot be removed, such as a folder that another user made meanwhile and Omega may only read, the files that were there before stay. The whole folder was removed first; that stopped half way, and the other files in it were gone. It is now put back in place: what did not change is left alone, a changed file, or one that got a second name, is replaced only when its copy is written, and the error names what could not be put back. A socket that was there before stays too.

Upgrade: nothing to do.
