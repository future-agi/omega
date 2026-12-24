---
"@omega/cli": patch
---

Fixed: when a command moved a file over another one that Omega also edited, `/rewind --files` and `/rewind --both` brought back only the second file, and the text of the first was gone. Both come back now. A file that you or a command deleted stays away and is listed, as before. After `--files` the list names `--include-unscoped`, which still works then.
