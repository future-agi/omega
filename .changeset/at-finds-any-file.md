---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: in the full-screen chat, `@` now finds a file by its name in a folder of any size. It used to look at the first 1,000 names only, and needed seconds in a large folder.
