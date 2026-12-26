---
"@omega/cli": patch
---

Fixed: when `omega memory erase --transcripts` erases a chat that is still open in a window, that window lets go of the messages too, and says so. An answer that is under way still comes to its end with them, and is not kept. What you write from then on is saved.
