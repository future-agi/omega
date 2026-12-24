---
"@omega/core": patch
---

Changed: deny rules, `requireApprovalFor` rules and the sandbox's `commandDenylist` also read a shell command line the way older versions of Bash do, such as the one that comes with macOS. An allow list covers a line of assignments alone only where both readings find the same commands. For any other line, what an allow rule covers stays the same, and so does the answer without rules.
