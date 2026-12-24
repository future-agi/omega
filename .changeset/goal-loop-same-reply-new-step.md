---
"@omega/cli": patch
---

Fixed: `/goal run` no longer stops as stalled when two replies in a row read nearly the same and each turn finished a new step, for example one mail to one customer after the other. The same step again with such a reply still stops it, and so do turns without a tool call.
