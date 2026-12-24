---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: `edit_file` and `file_write` no longer lose an edit when two Omega processes, such as two chats in one project, change one local file at the same moment. The tools already took turns inside one process; now they also do between the processes of one user on one machine, also for a new file in a new folder. An edit waits up to 40 seconds for another process, then fails without writing anything. Stopping the chat ends the wait, and the edit is not written.

Upgrade: nothing to change. While a file is being changed there is a small lock file in `/tmp/omega-edit-locks-<uid>` (the temporary folder on Windows); one older than ten minutes counts as left behind. Where that folder cannot be written, the tools take turns inside one process only, as before. A process that still runs an older version takes no such lock until it is restarted. `withFileMutationLock` and `withSandboxFileLock` take an optional `AbortSignal` as their last argument, which ends the wait.
