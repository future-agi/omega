---
"@omega/core": patch
"@omega/cli": patch
---

Changed: the rules for git commands in `omega chat` hold in a linked worktree, in a submodule and after `git init --separate-git-dir` as in any other folder: the same questions, the same cards, the same commands that stay with you, such as `git pull` and `git rebase`, and protected files such as `.env` stay as they are. Where commands cannot write outside the open folder, the chat says at once that git cannot change the repository there, and asks nothing. A line that names another repository with `GIT_DIR` or `--git-dir` is refused when it would change something.

Upgrade: nothing to do. Background tasks work in their own checkouts as before.
