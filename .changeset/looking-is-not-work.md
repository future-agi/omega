---
"@omega/cli": patch
---

Fixed: in the full-screen chat, an answer that came only from commands that look something up (`ls`, `cat`, `wc`, `grep`, `git status` and the like) is no longer sent to a second model for a check. After a command that writes, builds or tests, the check runs as before.
