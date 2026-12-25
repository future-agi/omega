---
"@omega/cli": patch
---

Changed: `omega doctor` starts about 40 ms sooner on Windows, because real file paths are read only where a module name is checked.
