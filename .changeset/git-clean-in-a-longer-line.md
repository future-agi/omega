---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in `omega chat`, `git clean` and `git restore` run in a line by themselves or beside other commands, where Omega can keep protected files such as `.env` out of them. Behind `env`, `timeout`, `xargs` or `bash -c`, in a loop or a function they are refused, and the model is told to write the command out.

Upgrade: nothing to do.
