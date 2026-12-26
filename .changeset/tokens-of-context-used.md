---
"@omega/cli": patch
---

Fixed: For a model whose size is not known, the row at the bottom says how much really went out, such as "8k tokens of context used". Before, it could say "4 context used" at first, which was only your own words. The row below says "256k tokens in all" for the whole chat.
