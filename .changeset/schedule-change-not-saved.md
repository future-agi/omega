---
"@omega/cli": patch
---

Fixed: `/schedule` says when a new task could not be saved, for example in a folder that cannot be written, with the reason. The chat, full screen or line mode, still runs such a task, and saves it as soon as that works; if the chat closes before, the task is lost. A one-shot run (`omega chat "/schedule …"`) does not schedule it. `/schedule cancel` no longer reports a change that could not be saved as done.
