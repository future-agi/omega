---
"@omega/core": patch
---

Fixed: a command line with hundreds of `bash -c` scripts is checked faster: no part of it is searched twice.
