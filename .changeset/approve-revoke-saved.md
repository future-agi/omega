---
"@omega/cli": patch
---

Fixed: `/approve revoke <command>` also ends an answer that was saved for later chats, and takes every row of `/approve list`: a script, one line, edits, searches, a tool or a file. `/permissions revoke <id>` ends the answer of this chat with the saved one, so the command asks again at once. `/mode default` says which yes to edits it ends and what is still allowed.
