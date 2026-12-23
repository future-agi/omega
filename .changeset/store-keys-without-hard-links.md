---
"@omega/core": patch
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: Omega can save workflow runs, memory and other encrypted stores where the system refuses hard links, as Android does for every app (Termux). Before, `omega workflow run` stopped there with "The store key file … could not be read or created", `omega memory put` failed, and every chat turn said "not saved to project memory: write failed". The key files and lock files are now created directly in that case, still exclusively: a key another process has just made is used, never replaced. Where hard links work, nothing changes.

Upgrade: nothing to change. A key set with `OMEGA_STORE_KEY` or `OMEGA_MEMORY_FILE_KEY` as a workaround keeps working; keep it set for the stores that were saved with it.
