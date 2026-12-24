---
"@omega/core": patch
"@omega/agent-harness": patch
"@omega/cli": patch
---

Fixed: on Windows, Omega no longer mistakes a file for another one that was made right before or after it. A write you declined no longer blocks the file next to it, an agent can read a file next to your credential file, `omega deploy --out` can replace an older bundle next to it, and a sandbox output folder given in other letter case is no longer taken for the folder next to it. NTFS gives such files neighbouring numbers, which Omega read as the same file.
