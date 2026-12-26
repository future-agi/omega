---
"@omega/cli": patch
---

Fixed: `omega dev` takes a file for a copy of its own output only when the copied line names that file, so a text that quotes such a line is watched again after five quiet seconds too. A copy that Windows PowerShell writes (`omega dev | Tee-Object studio.txt`) is recognised as well.
