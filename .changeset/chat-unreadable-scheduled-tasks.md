---
"@omega/cli": patch
---

Fixed: the chat no longer ends when `.omega/scheduled-tasks.json` cannot be read, for example because of its permissions. The full-screen chat says so once, with the reason and the path, and goes on. In line mode, `/schedule` answers with the reason, and a script that ran it ends with exit status 1. The scheduled tasks run again as soon as Omega can read the file, and Omega does not write to it before that.
