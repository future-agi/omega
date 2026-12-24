---
"@omega/cli": patch
---

Fixed: a chat started in `~/.omega` or a folder above it does not use the compiled form of Omega's program that is kept there, also when its arguments name another folder. Such a start is as fast as it was without it.
