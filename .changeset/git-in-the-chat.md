---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: git works in `omega chat`. `git add`, `commit`, `branch`, `tag`, `fetch`, a new branch with `switch -c` or `checkout -b`, and `restore` or `reset` to take an `add` back were refused without a question in every mode, full access included, because they write `.git`. They ask now, and work after a yes; under full access they run. Each of them asks every time. A line such as `npm test && git commit -am "…"` works too. For what can lose work, such as `git clean -f` or `git branch -D`, the card says what is gone afterwards, and full access asks as well. A protected file such as `.env` stays out of git. Omega does not run the project's hooks (husky, pre-commit, lefthook): the card and the result say so, and the command works without them. A command is still refused, with the reason, when the repository's settings name a program to start, when git-lfs has to send large files, and when a push goes to a folder of this computer. The card of every other push names the address it goes to. `switch` and `checkout` to another branch, `merge`, `rebase`, `cherry-pick`, `revert`, `pull`, `stash` and `reset` to another commit stay refused for now, and the answer says so: git would write over files that it ignores, such as your own `.env`. So after `switch -c`, go back to `main` in a terminal of your own. These commands come to the chat next.

Upgrade: nothing to change. Background lanes, `omega web` and your own sandboxes refuse these commands as before.
