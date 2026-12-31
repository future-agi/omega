---
"@omega/studio-ui": patch
---

Fixed: an edit in Studio's Keyed store does not replace what your program wrote meanwhile without a word. Save reads the item again first; when it was changed or deleted since you opened it, nothing is saved, the value it holds now is shown beside what you typed, and you choose which one stays. A search without a hit says that no item matches and shows all items again on request; it said that there are no items yet. Edit and Delete stand apart.
