---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `git switch main` and `git checkout main` work in `omega chat`, so you come back from a new branch without a terminal of your own. They go to a branch that is on this computer, after one question each time; the card names the branch. Omega still refuses it, and says why, when the other branch has another version of a file that holds secrets, or of one that Omega reads without a question, such as `AGENTS.md` or a file in `.omega`, and when git would write over something that is in no commit. Options, commits, tags, `merge`, `pull` and the like stay with you.

Upgrade: nothing to do.
