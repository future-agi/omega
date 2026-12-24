---
"@omega/cli": patch
---

Fixed: a finished `/background` task of a project's own role that edits files now waits for your review, as a `coder` task does. `/tasks` shows `attention: ready-to-review` and the full-screen chat counts it as `1 ready to review` until `/merge-task <id>`. It showed `attention: landed` before, although the files were only in the task's own worktree.
