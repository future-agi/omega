---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in a trusted folder `omega chat` asks nothing before `git stash`, `git stash pop` and `git clean -f` when there is nothing to put aside, to bring back or to delete: git says so itself. A line such as `git clean -f && if [ -e notes.txt ]; then echo there; fi` runs after one question. When the rest of a line keeps a `git clean` from running, the model gets the command to run by itself first.

Upgrade: nothing to do.
