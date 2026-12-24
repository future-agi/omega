---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows, chat asks before a command that names a folder on another computer with braces, such as `//{a,b}/share/file` or `//host/{a,b}/file`, as it does for `//host/share/file`.
