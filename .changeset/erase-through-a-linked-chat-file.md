---
"@omega/cli": patch
---

Fixed: when you keep `.omega/chat-sessions.json` of an earlier release somewhere else and link to it, erasing a chat now removes it from the file the link leads to. Before, the link was replaced by a new file, the erase was reported as verified, and the old file still held the chat. When the repository itself brings that link and it leads out of the repository, in a folder you have not trusted, its chats are neither copied nor erased, and the message says so: remove the link, or trust the folder.
