---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `git diff` in a fresh copy of a project is no longer reported as a change of the protected `.git`. Git writes the times of the files it has read into its index; that counts as reading when every program of the command is known to only read.
