---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: `omega memory erase --verify-receipts` no longer fails a receipt because another person saved the same words. It now counts a copy as the erase itself does. New receipts carry an `ownerMark` for this, which holds keyed digests and no ids.

Upgrade: a receipt of an earlier release has no `ownerMark`. When another person holds the same words, it still ends with exit status 3, as before.
