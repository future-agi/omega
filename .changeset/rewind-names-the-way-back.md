---
"@omega/cli": patch
---

Fixed: in the full-screen chat, `/redo` right after `/rewind --files` or `/rewind --both` now puts the files back. It said "nothing to redo" there. In a folder without git, very large files, and files in a very large folder, may not come back. The answer of `/rewind` names `/redo` when it changed or removed a file; a script gets that line on stderr.
