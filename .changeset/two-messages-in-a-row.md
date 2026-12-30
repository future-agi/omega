---
"@omega/core": patch
---

Fixed: Mistral no longer refuses a chat with two user messages in a row, which came up after a summary or a saved plan: they are sent as one. Other servers get them as before.
