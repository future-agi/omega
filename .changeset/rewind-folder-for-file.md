---
"@omega/cli": patch
---

Fixed: `/rewind` and `/redo` no longer stop halfway when a folder is now where they have to put a file. They change nothing, name the folder and say what to do. When a file is now where a folder was, the answer names that file instead of a system error, and on Windows nothing is changed there either.
