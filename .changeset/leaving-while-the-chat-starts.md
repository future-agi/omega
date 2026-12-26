---
"@omega/cli": patch
---

Changed: while `omega chat` is still starting, one Ctrl+C leaves it at once when nothing is typed and no message waits. It took two, and the shell came back only when the rest had loaded.
