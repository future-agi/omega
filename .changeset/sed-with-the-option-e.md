---
"@omega/core": patch
---

Fixed: `sed -n -e 1,5p file`, which only reads, was rated like a command that starts another program.
