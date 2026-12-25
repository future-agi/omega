---
"@omega/cli": patch
---

Fixed: past turns of chats with `--user` are kept by the whole user name, also for a name of more than 120 characters or one that looks like a key. Turns that an earlier version saved for such a name stay in their file and are not recalled; the chat says so when it starts, and `/trajectdb status` names the file. Nothing changes for other names.
