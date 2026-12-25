---
"@omega/cli": patch
---

Fixed: In `omega chat --no-tui`, a turn that you stopped with Ctrl-C and then took out of the chat no longer reaches the model. After `/rewind`, `/clear`, `/new`, `/retry --replace`, `/checkpoint-fresh`, `/delete confirm` or `/resume` of another session, the next message still told the model that its previous answer was interrupted and stands in the conversation above, though it was gone.
