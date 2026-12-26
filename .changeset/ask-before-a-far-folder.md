---
"@omega/cli": patch
---

Changed: on Windows, `omega chat --json` cannot ask, so it ends with exit code 1 in a folder that you have not trusted when one of its settings or instruction files is a link to another computer.
