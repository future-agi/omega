---
"@omega/core": patch
---

Fixed: a chat on Linux reads what you type while it starts, also on a computer with thousands of folders under `/run`. It looked through all of them in one piece, and no key was read for that time.
