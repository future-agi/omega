---
"@omega/core": patch
---

Fixed: on Linux, a file tool that deletes a folder with all its contents no longer stops with `ENOENT` when a file in it has a name that is not valid UTF-8. Before, part of the folder was already deleted and the rest stayed.

Upgrade: nothing to do for code that uses `@omega/core`.
