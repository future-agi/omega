---
"@omega/core": patch
---

Fixed: a command line that goes into many folders, such as `for d in packages/*; do (cd "$d" && npm test); done`, is checked to its end for more folders.

Upgrade: nothing to do.
