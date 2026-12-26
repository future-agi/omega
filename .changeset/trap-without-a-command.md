---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a shell line that only ignores a signal, for example `trap '' TERM; npm start`, is no longer taken for one that runs a command later. `omega chat` does not ask about it for that reason, and `omega web`, which cannot ask, does not refuse it for that reason.
