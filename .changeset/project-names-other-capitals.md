---
"@omega/cli": patch
---

Fixed: a file in `.omega/` that came with the project is recognised as such also when git lists its name in other capitals and the disk does not tell capitals apart, as on macOS and Windows.
