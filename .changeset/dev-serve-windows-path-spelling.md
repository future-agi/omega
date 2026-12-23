---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: on Windows, `omega dev` and `omega serve` start in a folder whose path is written another way than Windows stores it: with the drive letter in lower case (`cd /d c:\project` in Command Prompt), a short name such as `C:\PROJEC~1`, or a drive made with `subst`. Before, they stopped with "An admitted root is not its own canonical realpath".
