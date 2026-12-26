---
"@omega/cli": patch
---

Fixed: when Omega changed a file outside your folder, the row at the end of its work names that file with its whole path and no longer offers `/diff`, which does not show it. When Omega refused to change a private file there, the row says "a change" in place of an inner word, and the sentence below names the file.
