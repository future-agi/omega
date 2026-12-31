---
"@omega/memory": patch
---

Fixed: saving a note holds up the program far less when many notes are there already. Each new note is compared with the older ones of its scope to find what it contradicts, and that cut every older note into words again at each save. The words of an older note are now read once and kept while the log is open, and notes that cannot match are left out before the comparison. The findings are the same.
