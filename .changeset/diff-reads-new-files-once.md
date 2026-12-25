---
"@omega/cli": patch
---

Fixed: an edit or a command in the full-screen chat got slower with every new file that git does not know yet, up to 0.2 seconds with 20 of them. Omega reads such a file for its check of the turn, and now does so once for as long as the file stays the same.
