---
"@omega/cli": patch
---

Fixed: `omega memory erase --transcripts` names a file of the saved chats that it cannot read, for example because another user owns it, and exits with 3 instead of 0. Everything else is erased, and the receipts read `verified=false` until the file can be read and the same erase has run again. The list of the chats, `index.json`, is written anew when it cannot be read. The erase, `omega sessions rm` and `/delete` also take the chat out of a list that an earlier chat set aside as `index.json.corrupt-<time>`, and the erase finds a chat that only such a list still names. `omega sessions rm` and `/delete` name a file that cannot be read under "Still there", and `/delete` no longer says then that the chat had no saved messages.
