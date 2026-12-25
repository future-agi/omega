---
"@omega/cli": patch
---

Fixed: `omega chat --memory-store <path>` says that the memory is not used when the file is below another file or in a folder you may not open. The chat went on without a memory and did not say so. When a name is too long, the line now says so in words, not with the code `ENAMETOOLONG`.
