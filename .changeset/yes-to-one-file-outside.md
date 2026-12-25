---
"@omega/cli": patch
---

Added: Omega can change one file outside the open folder, such as `~/notes/todo.txt`, when you say yes to it. The card shows the whole path and the change; `2` covers further changes to exactly this file in this chat, and `/undo` takes them back. The model does not get to read the file. Files with keys, hidden files, start files and system folders stay closed.
