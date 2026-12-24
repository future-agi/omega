---
"@omega/cli": patch
---

Fixed: `/compact` shows what its summary cost, the same amount that `/cost` counts for it, whenever a price is known. It names the model when another one than the chat's wrote the summary. `/cost` has one line for each model that wrote a part of the summary.
