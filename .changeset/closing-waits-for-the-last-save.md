---
"@omega/cli": patch
---

Fixed: closing a chat while a message is at its end waits for the last save of it, which holds what the message cost.
