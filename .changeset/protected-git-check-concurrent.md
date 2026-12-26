---
"@omega/core": patch
---

Changed: the check that a command left a protected path such as `.git` unchanged now reads the files of each folder concurrently instead of one at a time. It still hashes every file body it hashed before and gives the same result for the same files. Folders and links are still walked one at a time and in order, so a folder that links back to itself fails at the same point as before. In a clone with many refs, logs and a worktree, each check is about 13 ms shorter, and `omega chat` runs it before and after every shell, search and file-listing command. At most 16 MB of file contents are held at once; a larger file is read on its own, as before.

Upgrade: nothing to change. No export or option of `@omega/core` changes.
