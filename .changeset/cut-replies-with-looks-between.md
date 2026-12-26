---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a run also ends when the output limit cut ten replies in the middle of a tool call and no step between them got anything done, for example when the model reads the same file again after each cut reply. It used to go on until the turns or the budget were used up. A step that changes something or finds something new starts the count again, and a run in which fewer than one reply in three is cut goes on. The error is the one for three cut replies in a row, `OMEGA_OUTPUT_LIMIT_REPEATED`, with `limit: 10`.
