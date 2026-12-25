---
"@omega/cli": patch
---

Fixed: in line mode, `/diff` marks a file that Omega deleted, shows both places of a file it moved, and names a changed file whose content the chat does not hold, with the reason. `/diff --json` has them as `"deleted": true` and `notShown`.
