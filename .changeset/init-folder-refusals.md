---
"@omega/cli": patch
---

Fixed: where `omega init` can't make or write its folder, it now says why and what to run instead of printing the file system's error (`EPERM: operation not permitted, mkdir ...`). This covers a folder you may not write to (a terminal that opened in `C:\Windows\System32` or `C:\`), a file with the folder's name, and a name with a character Windows does not allow. `omega init my agent` shows how to write a name with a space. Each still exits 1.
