---
"@omega/cli": patch
---

Fixed: the line about a changed file counts all of its lines. For a change of more than 64,000 characters it counted only the beginning, such as +970 for a new file of 3,000 lines.
