---
"@omega/core": patch
"@omega/cli": patch
---

Changed: one yes can hold for git in a chat. After `2` on the card, Omega does not ask again in this chat for git commands of this project that lose nothing: `git add` and taking it back, `commit`, `mv`, a new branch, `tag` and `fetch`. A push, a change to a branch or a remote that is there, and whatever can lose work still ask each time. So does a commit that takes a file along that holds secrets by its name, such as `.env`, `prod.env` or `server.key`: the card names it, also when somebody staged it before, and when the message is read from it. `git add -f` of a file that `.gitignore` keeps out asks too. `git stage` counts as `git add`. On Windows every git command asks as before.

Upgrade: nothing to change. Background lanes, `omega web` and your own sandboxes refuse `git stage` now, as they refuse `git add`.
