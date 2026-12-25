---
"@omega/cli": patch
---

Fixed: control characters in a variable that names the model are removed from what `omega setup` prints, as in `omega chat`, and one line on stderr says so. In a chat this line starts on a line of its own.
