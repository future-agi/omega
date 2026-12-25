---
"@omega/cli": patch
---

Fixed: Omega can write a new file of more than about 120,000 characters when it asks before file changes. The full screen ended the turn with "Message failed. Use /model to choose another model." before the approval card came, and the file was not written.
