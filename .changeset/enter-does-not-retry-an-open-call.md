---
"@omega/studio": patch
---

Fixed: in Studio, Enter no longer presses **Retry this step** after a run was cut off in the middle of a tool call. Retry can make that call a second time, an order for example, and it was the marked button. Now it is an ordinary button there. The card and the chat name the call, say that it may have gone through and what to do first.
