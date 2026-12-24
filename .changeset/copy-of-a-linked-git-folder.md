---
"@omega/core": patch
---

Fixed: `cp -r`, `cp -R` and `cp --recursive` of a link into the `.git` folder of a nested repository are asked about, as `cp -a` is. Such a copy is a link to the same place. With `-L` the files themselves are copied, and nothing is asked.
