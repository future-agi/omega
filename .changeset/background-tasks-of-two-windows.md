---
"@omega/cli": patch
---

Fixed: the answer of a background task is no longer lost when the same chat is open in a second window that closes later, and tasks started in the second window stay in the list. Each window saves only what it changed. `/tasks` shows the tasks of the other window too: a task that runs there is called running, with where it runs, and no longer "stale" with a command that removes its folder.
