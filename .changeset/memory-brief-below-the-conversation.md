---
"@omega/cli": patch
---

Fixed: a rule that `omega chat` had saved to memory no longer wins over what the user says now. The memory brief in the instructions repeats earlier messages, such as "always reply in JSON", also in the turn in which the user takes the rule back. In `omega chat`, and in `omega run` with a memory store, it now starts by saying that what the user says in this conversation wins over anything saved.
