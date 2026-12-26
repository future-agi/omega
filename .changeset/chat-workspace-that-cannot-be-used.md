---
"@omega/cli": patch
---

Fixed: `omega chat --workspace <path>` says on stderr when the folder did not exist and was created, with its full path, so a mistyped name is seen. When the path is a file, or a folder that cannot be created or opened, a line on stderr names the path and the cause, and says that files, commands and the saved session do not work there. A script still gets its answer, as before.
