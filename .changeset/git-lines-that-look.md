---
"@omega/cli": patch
---

Fixed: more git commands that only show something need no card in a folder that is not trusted, such as `git branch --list 'feat/*'`, `git log --since "2 weeks ago"`, `git grep -n TODO`, `git tag`, `git stash list -1`, `git reflog`, `git rev-list --count HEAD`, `git config user.name` and `git -C packages/web status`. They asked before, without a reason on the card.
