---
"@omega/cli": patch
---

Fixed: when the chat does not run a git command that you can run yourself, such as `git merge main`, it says why and that you can type it in a terminal of your own. The full screen only said "not allowed here"; `omega chat --no-tui` said "Shell failed" and cut the reason off. The same there for a file outside the open folder.
