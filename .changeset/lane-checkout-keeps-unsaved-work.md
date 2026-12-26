---
"@omega/cli": patch
---

Fixed: `omega chat` keeps work of yours in the worktree of a background task in three more cases. A commit that you make while the worktree is still being set up keeps the worktree when you cancel the task or leave the chat, and one line says where it is. A commit that you make at the moment the worktree is removed keeps its branch, and one line gives the `git merge` command for it. A Git repository that was added and committed inside the worktree keeps the worktree. Also, when the setup command of a worktree fails after a commit, the message now names the branch that has it.
