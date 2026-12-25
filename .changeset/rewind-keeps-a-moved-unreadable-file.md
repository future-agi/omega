---
"@omega/cli": patch
---

Fixed: `/rewind` no longer removes a file that a command moved when that file could not be read at the moment a file tool named it, for example without read permission.
