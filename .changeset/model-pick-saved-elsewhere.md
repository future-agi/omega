---
"@omega/cli": patch
---

Fixed: in the full-screen chat, `/model <name>` switches at once when the key was saved in another window. After a sign-out and a new sign-in outside the chat it asked for the key again, although one was saved.
