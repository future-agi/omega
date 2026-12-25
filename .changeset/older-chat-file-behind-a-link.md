---
"@omega/cli": patch
---

Fixed: when you keep `.omega/chat-sessions.json`, the chat file of earlier releases, somewhere else and link to it, a chat removed with `omega sessions rm` or by the session limits is removed from the file the link leads to. Before, the link was replaced by a new file, and the old file still held the chat.

When a project brings that file as a link that git tracks and that leads out of the repository, and you name that store with `--session-store` in a folder you have not trusted, its chats are neither copied into the project nor erased. The message says so: remove the link, or trust the folder. Before, they were copied; a link to a chat folder was already refused.
