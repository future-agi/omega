---
"@omega/cli": patch
"@omega/core": patch
---

Changed: on Windows, Omega checks a folder that you have not trusted before it opens it, however you start it: a plain `omega chat`, `--worktree` or `omega web`. When one of the folder's instruction files or settings is a link to another computer, Omega asks one question first; where nobody can answer, it says why it does not start. When git would go to another computer from there, Omega leaves git alone and says so once in the chat; `/trust` changes that. `--worktree` then says that it needs git, and no longer that a worktree is none. A picture, PDF, sound or film on another computer that a message names is read only after your yes, and not at all when the model cannot take such a file.
