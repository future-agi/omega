---
"@omega/cli": patch
---

Fixed: in a folder without Git, `/rewind` could leave a file that Omega had just made, with its first text, when Omega edited it again in the same message. It is removed now, as in a Git folder.
