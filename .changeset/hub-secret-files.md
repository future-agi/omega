---
"@omega/cli": patch
---

Fixed: `omega hub check` and `omega hub publish` refuse the files that `omega deploy` treats as secrets, by their name or their text. The message names the file and the kind of value, never the text.
