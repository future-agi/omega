---
"@omega/cli": patch
---

Fixed: when a link that came with a project nobody has trusted leads `omega web --mind-dir <folder>` to a memory from before 1.8, which is not encrypted, that memory is read and never changed.
