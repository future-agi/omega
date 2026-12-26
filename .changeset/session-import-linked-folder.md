---
"@omega/cli": patch
---

Fixed: `omega sessions import` finds the sessions of this folder also when `--workspace`, or the path the other tool saved, goes through a symbolic link. It counted them as sessions of another folder.
