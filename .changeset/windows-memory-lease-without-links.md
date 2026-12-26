---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: `omega chat` and `FileMemoryStore` go on saving memory while a virus scanner or a backup has the small lock file open that guards the memory file. The save counts, and the next one does not wait for it. A memory file also works on a drive without links, such as a FAT stick, where the first save ended with `EPERM` or `ENOSYS`.
