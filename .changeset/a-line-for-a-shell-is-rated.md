---
"@omega/cli": patch
---

Fixed: in `omega chat`, the line that a command hands to a shell is now rated like a line of the shell tool as well, and the stricter of the two answers counts. Omega asks more often before such a command runs, above all when it uses files outside the open folder.
