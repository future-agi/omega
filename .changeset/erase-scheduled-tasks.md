---
"@omega/cli": patch
---

Fixed: `omega memory erase --user <id> --transcripts` also erases the user's `/schedule` tasks, which hold the text the user asked to run. Tasks of other users, and tasks that name no user, stay. The answer gives the number, also with `--dry-run` and `--json`. A file of tasks that cannot be read refuses the erase before anything is erased (`MEMORY_ERASE_SCHEDULED_TASKS`), and an erase without `--user` counts the tasks that stay on its last line. A chat that is still open does not write an erased task back, and two chats that are open at the same time no longer lose the tasks the other one adds.
