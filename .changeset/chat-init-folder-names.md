---
"@omega/cli": patch
---

Fixed: `/init` leaves `.git` and Omega's own folder `.omega` out of its counts, its summary and the AGENTS.md it proposes. A folder that the chat may not list, such as `.ssh`, is named as a directory and no longer as a file.
