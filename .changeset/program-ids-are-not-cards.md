---
"@omega/memory": patch
"@omega/core": patch
---

Fixed: an id or a digest that a program writes into a data field of a memory is no longer masked as a card number when its digits happen to pass the card check. About 1 in 240 SHA-256 fingerprints did, and a decision about a lesson then named no lesson. This covers a data field or key whose whole value is a SHA-256 digest (also `sha256-<digest>` and `sha256:<digest>`), and the ids Omega gives to lessons and trace trends, such as `lesson-9ed949798632306839857d5d`. It also covers such a value in the metadata of a learned lesson; there, one used as a key or as a tag is still checked. So is the rare trend id that has no letter in its digits, because it cannot be told from a card number. Card numbers in any text, and in every other data field, are masked as before. A write gate of your own reads the metadata of a lesson as text, as before, and its answer is stored, with one exception: when all it did to such an id was to mask the same digits as the built-in card check, with the same label and as `pii.credit-card`, the id is kept.

Upgrade: nothing to change. An id that an earlier version already masked cannot be restored.
