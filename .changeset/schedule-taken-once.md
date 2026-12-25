---
"@omega/cli": patch
---

Fixed: a due `/schedule` task runs once per due time. A run starts only after Omega has saved that it is taken, so several open windows of one project no longer each send the same task, and a task whose file cannot be saved, for example on a full disk, is no longer sent again after every turn: it does not start, your own question is answered, the chat says once why, and the task starts when the file can be saved. A task that only this chat holds, because it could not be saved yet, still runs in this chat, unless a saved task waits for it.
