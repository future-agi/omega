---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `git merge NAME`, `git cherry-pick`, `git revert`, `git stash`, `git stash pop`, `git reset` to another commit and `git checkout COMMIT -- FILE` work in `omega chat`, each in its plain form and after one question each time. The card names the files that change before anything changes, and says where git will stop at conflicts. Where a file that is changed here is in the way, the chat says so and asks nothing. Omega refuses them, and says why, when a file changes that holds secrets or that can start programs, and when git would write over something that is in no commit. A branch that changes `AGENTS.md` is no longer refused: the card says that this file tells Omega how to work. For `git pull` use `git fetch` and then `git merge --ff-only origin/main`; `rebase` stays with you.

Upgrade: nothing to do. Merges, `cherry-pick`, `revert` and `stash pop` need git 2.40 or later.
