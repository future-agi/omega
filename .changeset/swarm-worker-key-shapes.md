---
"@omega/cli": patch
---

Fixed: `omega worker --swarm` masks keys by their shape too, not only the saved ones, in a member's error, its progress line and its transcript. A member's answer is unchanged. In a transcript a single text longer than about two million characters is cut, and entries far above the size limit are left out; both say so.

Upgrade: nothing to do.
