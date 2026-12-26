---
"@omega/cli": patch
---

Changed: `node --check a.js` and `bash -n a.sh` need no question any more, alone or joined with `grep`, `head`, `wc` and the like. They only say whether the text of a file is right and start nothing of it.
