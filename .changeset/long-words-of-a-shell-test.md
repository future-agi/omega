---
"@omega/cli": patch
---

Fixed: Omega reads a long word in a shell test, such as `[ "$a/$b" = x ]`, in one pass, so the question about such a line comes at once.
