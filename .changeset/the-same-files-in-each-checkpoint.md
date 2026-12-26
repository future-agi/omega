---
"@omega/cli": patch
---

Fixed: in a folder without git that holds more than 64 MB, each checkpoint takes the same files as long as the folder does not change: the first ones that fit, in the order of their paths. Before, the disk decided: `/rewind` could bring back a file at one time and leave it as it was at the next. As before, the answer names each file that stays as it is, up to 20.
