---
"@omega/cli": patch
---

Fixed: two launches of `omega chat --worktree <name>` that make the same worktree at the same moment no longer fail with a Git error. The second one waits for the first and opens the worktree it made.
