---
"@omega/cli": patch
---

Fixed: at a terminal, the first line `omega chat "<message>"` prints after its start-up spinner keeps its first letter ("No model is connected", not "o model is connected"), and no stray `K` appears below it.
