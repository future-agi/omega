---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows, Omega reads a path without a drive letter in a command as Windows does: on the drive of the folder that the command runs in.
