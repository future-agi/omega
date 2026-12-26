---
"@omega/memory": patch
---

Fixed: saving a note no longer gets slower with every note that is already there. Each new note is compared with the older ones of its scope to find what it contradicts, and that comparison cut every older note into words each time. Notes that cannot match are now left out after a quick look. The findings are the same.
