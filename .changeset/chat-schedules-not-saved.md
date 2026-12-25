---
"@omega/cli": patch
---

Fixed: the chat no longer loses schedules without a word when it cannot write `.omega/scheduled-tasks.json`, for example those you made before you trusted the folder. They stay in this chat, one line names the file and the reason, and the next save that succeeds writes them too. When the file cannot be read, a script that runs `/schedule` now gets the reason on stderr as well as stdout; piped input goes on with its next line, and the exit status stays 1. Line mode also shows the path of the folder without control characters, in this answer and in its welcome text.
