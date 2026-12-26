---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: work that Omega saved in its temporary folder is no longer lost when the chat ends. Asked to save your uncommitted changes as a patch, Omega could write it to `$TMPDIR`, take the changes back and name the place, and the folder was deleted with the chat. Now a file or folder there that an answer names is copied at once to `~/.omega/kept/<date>/`, and so is everything in it when a command throws work away, Omega's or your own (`git reset --hard`, `git clean`, `git checkout -- FILE` and the like). A line says where the copy lies: below the answer, when you open the chat again, and when it ends. A copy is never changed or deleted. When a command leaves a new file there, its result tells the model that the folder is deleted with the session.
