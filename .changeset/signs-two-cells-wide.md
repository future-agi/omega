---
"@omega/cli": patch
---

Fixed: The chat is no longer torn in a terminal that draws signs such as `●`, `…`, `→` and `─` in two cells, as many do with a Chinese, Japanese or Korean font. Omega asks the terminal once at the start how wide they are, and counts with that. A Chinese, Japanese or Korean text that is cut no longer takes one cell more than there is.
