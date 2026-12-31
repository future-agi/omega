---
"@omega/cli": minor
---

Added: `omega sessions rm <session-id> --confirm` deletes one saved chat from the command line, with what `/delete` takes in a chat: its messages, the background tasks it finished, the records of its past turns and what memory kept of it. What you asked Omega to remember and the files it made stay, and the answer names what else is left. A chat that is open in another window, or whose background task still works, is refused. When several people have a chat of that name, `--user <id>` names one.
