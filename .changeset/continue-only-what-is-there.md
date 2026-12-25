---
"@omega/cli": patch
---

Fixed: In the full-screen `omega chat`, `/continue` no longer runs a cancelled turn that is not in the chat any more. After `/rewind`, `/delete confirm` or `/checkpoint-fresh`, or in another session after `/resume`, it sent the cancelled message to the model again. Now it opens the list of sessions there.
