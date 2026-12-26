---
"@omega/core": patch
"@omega/cli": patch
---

Changed: before `git clean -f`, `git restore`, `git checkout -- FILE`, `git branch -D` and `git stash drop`, the card in `omega chat` names what would be gone: the files, the commits that are on no other branch, or which stash it is and what is in it. When more would go by the time you say yes, for example because a newer stash was made in another window, the chat asks again and loses nothing with the first yes. `git stash drop` without a stash is refused at once, with a sentence that says so.

Upgrade: nothing to do.
