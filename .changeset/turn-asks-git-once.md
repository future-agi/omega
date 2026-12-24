---
"@omega/cli": patch
---

Changed: to see which files you had already changed, a turn in `omega chat` runs one `git diff`, and no `git` outside a Git repository. Two short `git` calls come before it and read which programs the project's git settings and its submodules name, so that none of them starts. On Linux they add about 10 milliseconds to that answer in a small project, and about 40 in one with 31,000 files. The first turn in a repository has one more call, and each checked-out submodule about three more in every turn. They start together with the request to the model. The first tool that can change files waits for the answer, for one second at most, so files you changed before the turn stay out of "Existing test files changed in this turn". When `git` takes longer or fails, or when more than 5,000 files were changed already, the turn goes on and that line says that some of the files may have been changed before it.
