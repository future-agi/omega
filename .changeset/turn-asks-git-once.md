---
"@omega/cli": patch
---

Changed: to see which files you had already changed, a turn in `omega chat` starts one `git` process (two in the first turn in a repository), and none outside a Git repository. It starts together with the request to the model. The first tool that can change files waits for the answer, for one second at most, so files you changed before the turn stay out of "Existing test files changed in this turn". When `git` takes longer or fails, or when more than 5,000 files were changed already, the turn goes on and that line says that some of the files may have been changed before it.
