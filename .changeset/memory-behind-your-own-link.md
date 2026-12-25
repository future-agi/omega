---
"@omega/cli": patch
---

Security: when `.omega`, or a memory file in it, is a link that leads out of a project, the memory behind it is used without a question only when the link was there before the update and you chatted in that folder with an earlier release, or in a git worktree when the link leads to its checkout. Any other link waits until you trust the folder, also when git does not track it.

Upgrade: for a link you made after the update, or in a folder where you never chatted, run `omega permissions trust-directory trusted` once in that folder. A script can name the memory with `--memory-store` or `--store` instead. When git tracks the link, or cannot say whether it does, the memory waits for trust in every case. `omega memory` commands without `--store` (for `omega memory team`, `--root`) do not use it either then, and the error names both ways on.
