---
"@omega/cli": patch
---

Security: memory outside an untrusted folder is set aside until you trust it.

Upgrade: when a link that is not committed shares one `.omega` between several folders, such as git worktrees, and you had used `omega chat` in a folder since you made its link, its memory goes on as before. In every other such folder, trust it once with `omega permissions trust-directory trusted`, or name the file with `--memory-store`.
