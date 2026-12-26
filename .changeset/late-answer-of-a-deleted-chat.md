---
"@omega/cli": patch
---

Fixed: a chat that is open in two windows is deleted in one of them while the other still waits for an answer. What memory had kept of that late answer now goes before the rest of the chat. Leave the second window open for a moment after you delete the chat, so that this can happen.
